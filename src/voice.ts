import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Transcriber } from './media.js';
import { onPath } from './sandbox.js';

/**
 * Speech input (/voice), as in Claude Code: with voice on, holding Space on an empty input line
 * records (mode "hold"), or a tap of Space starts and a second one ends the recording (mode
 * "tap"); Esc throws a recording away. What was said is written down by the model for speech
 * ("models.voice", or the model of the conversation if it takes in audio) and put into the line.
 *
 * The microphone is read by a program of the system: on Windows by PowerShell, which needs
 * nothing installed; elsewhere by arecord, SoX (rec) or ffmpeg, whichever is there.
 */

export const VOICE_MODES = ['hold', 'tap'] as const;
export type VoiceMode = (typeof VOICE_MODES)[number];

export const isVoiceMode = (value: string): value is VoiceMode => (VOICE_MODES as readonly string[]).includes(value);

/** The mode the settings ask for ("voice": { "enabled", "mode" }); off unless it is switched on. */
export function voiceModeOf(settings: { enabled?: unknown; mode?: unknown } | undefined): VoiceMode | 'off' {
  if (settings?.enabled !== true) return 'off';
  return settings.mode === 'tap' ? 'tap' : 'hold';
}

/** A program that records from the microphone into a WAV file, and how it is told to stop. */
export interface RecorderSpec {
  name: string;
  file: string;
  args: (out: string) => string[];
  env?: (out: string) => Record<string, string>;
  /** "interrupt" ends it with Ctrl+C (SIGINT); text is written to its input. */
  stop: 'interrupt' | { input: string };
}

/**
 * Records on Windows with the multimedia functions of the system (winmm), which every Windows has.
 * It records until a line arrives on its input, then saves the file and ends.
 */
const WINDOWS_RECORDER = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public static class BrainMci { [DllImport(\"winmm.dll\", CharSet = CharSet.Unicode)] public static extern int mciSendStringW(string command, StringBuilder buffer, int size, IntPtr callback); }'",
  'function Send($command, $needed = $true) { $code = [BrainMci]::mciSendStringW($command, $null, 0, [IntPtr]::Zero); if ($code -ne 0 -and $needed) { [Console]::Error.WriteLine("The recording failed (MCI error $code)."); exit 2 } }',
  "Send 'open new type waveaudio alias brainrec'",
  // 16 kHz, one channel, 16 bits: what speech models take. A device that cannot do it records as it can.
  "Send 'set brainrec bitspersample 16 channels 1 samplespersec 16000 bytespersec 32000 alignment 2' $false",
  "if ($env:BRAIN_RECORD_TRY) { Send 'close brainrec'; exit 0 }",
  "Send 'record brainrec'",
  '[void][Console]::In.ReadLine()',
  "Send 'stop brainrec'",
  'Send "save brainrec `"$env:BRAIN_RECORD_FILE`""',
  "Send 'close brainrec'",
].join('; ');

/** The ways to record, best first, on each kind of system. */
function recorders(platform: NodeJS.Platform): RecorderSpec[] {
  const sox: RecorderSpec = { name: 'SoX (rec)', file: 'rec', args: (out) => ['-q', '-c', '1', '-r', '16000', '-b', '16', out], stop: 'interrupt' };
  const ffmpeg = (input: string[]): RecorderSpec => ({ name: 'ffmpeg', file: 'ffmpeg', args: (out) => ['-loglevel', 'error', ...input, '-ac', '1', '-ar', '16000', '-y', out], stop: { input: 'q' } });
  if (platform === 'win32') {
    return [{ name: 'Windows (PowerShell)', file: 'powershell.exe', args: () => ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_RECORDER], env: (out) => ({ BRAIN_RECORD_FILE: out }), stop: { input: '\n' } }];
  }
  if (platform === 'darwin') return [sox, ffmpeg(['-f', 'avfoundation', '-i', ':0'])];
  return [{ name: 'arecord', file: 'arecord', args: (out) => ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', out], stop: 'interrupt' }, sox, ffmpeg(['-f', 'pulse', '-i', 'default'])];
}

/** The way to record on this system; undefined when none of the programs is there. */
export function findRecorder(platform: NodeJS.Platform = process.platform, exists: (program: string) => boolean = (program) => onPath(program, platform)): RecorderSpec | undefined {
  return recorders(platform).find((spec) => platform === 'win32' || exists(spec.file));
}

/** What to install for speech input where nothing records. */
export function recorderHint(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return 'Install SoX (brew install sox) or ffmpeg.';
  return 'Install alsa-utils (arecord), SoX or ffmpeg.';
}

/** Starts a program; replaced in tests. */
export type Spawner = (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => ChildProcess;

const realSpawn: Spawner = (file, args, { env }) => spawn(file, args, { env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });

/** How long a recorder gets to save its file once it was told to stop. */
const STOP_MS = 5000;

/** Where the end of brain is heard: `process`. */
export interface ExitEvents {
  once(event: 'exit', listener: () => void): unknown;
  off(event: 'exit', listener: () => void): unknown;
}

/** A recording that runs. */
export class Recording {
  private ended: Promise<number | null>;
  private errors = '';

  private constructor(
    private spec: RecorderSpec,
    private child: ChildProcess,
    private dir: string,
    private out: string,
    private stopMs: number,
    exits: ExitEvents,
  ) {
    child.stderr?.on('data', (chunk: Buffer) => (this.errors += chunk.toString()));
    // The recorder is a program of its own and would outlive brain, with the microphone on.
    const end = () => child.kill();
    exits.once('exit', end);
    this.ended = new Promise((done) => {
      child.on('error', (err) => {
        this.errors += err.message;
        done(null);
      });
      child.on('close', (code) => done(code));
    });
    void this.ended.then(() => exits.off('exit', end));
  }

  /**
   * Starts recording into a file of a folder of its own. `stopMs` is how long it gets to save the
   * file once told to stop; `exits` where the end of brain is heard, which ends the recording too.
   */
  static start(spec: RecorderSpec, env: NodeJS.ProcessEnv = process.env, run: Spawner = realSpawn, stopMs = STOP_MS, exits: ExitEvents = process): Recording {
    const dir = mkdtempSync(join(tmpdir(), 'brain-voice-'));
    const out = join(dir, 'speech.wav');
    const child = run(spec.file, spec.args(out), { env: { ...env, ...spec.env?.(out) } });
    return new Recording(spec, child, dir, out, stopMs, exits);
  }

  /** Ends the recording and gives what was recorded, as WAV. Throws when the program failed. */
  async stop(): Promise<Buffer> {
    const { stop } = this.spec;
    if (stop === 'interrupt') this.child.kill('SIGINT');
    else this.child.stdin?.end(stop.input);
    const timer = setTimeout(() => this.child.kill(), this.stopMs);
    await this.ended;
    clearTimeout(timer);
    try {
      return readFileSync(this.out);
    } catch {
      throw new Error(`${this.spec.name} recorded nothing${this.errors.trim() ? `: ${this.errors.trim().split('\n')[0]}` : '.'}`);
    } finally {
      rmSync(this.dir, { recursive: true, force: true });
    }
  }

  /** Throws the recording away. */
  cancel(): void {
    this.child.kill();
    void this.ended.then(() => rmSync(this.dir, { recursive: true, force: true }));
  }
}

/** What speech input needs of the session. */
export interface VoiceHost {
  /** Writes down what was said; undefined when there is no model for it. */
  transcriber(): Transcriber | undefined;
  /** The way to record; undefined when there is none. */
  recorder(): RecorderSpec | undefined;
  /** Starts a recording. */
  record(spec: RecorderSpec): Recording;
  /** Shows a short note under the input line. */
  flash(text: string, ms?: number): void;
  /** Says something above the input line. */
  say(text: string): void;
  /** Puts what was said into the input line, or sends it. */
  deliver(text: string): void;
  /** Takes the spaces back that the start of holding Space typed. */
  clearLine(): void;
}

/** The pause between repeats of a held key: shorter means the key is held. */
const REPEAT_MS = 120;
/** No repeat for this long: the key was let go. */
const RELEASE_MS = 400;
/** How long a note about a recording stays. */
const NOTE_MS = 60_000;

/** Speech input at the input line: the keys, the recording, and what was said. */
export class VoiceInput {
  mode: VoiceMode | 'off' = 'off';
  private recording?: Recording;
  /** When Space was last pressed on a line holding nothing else, for telling a held key from a tap. */
  private lastSpace = 0;
  private release?: NodeJS.Timeout;
  /** Writing down what was said; a new recording waits until it is done. */
  private writing = false;

  constructor(private host: VoiceHost) {}

  /** True while it records. */
  get recordingNow(): boolean {
    return this.recording !== undefined;
  }

  /**
   * Space at the input line; `draft` is what the line holds. Returns true when the key was taken
   * for speech; otherwise it types a space as always.
   */
  space(draft: string, now = Date.now()): boolean {
    if (this.mode === 'off' || this.writing) return false;
    const running = this.recording;
    if (this.mode === 'tap') {
      if (running) {
        void this.finish(running);
        return true;
      }
      return draft === '' && this.begin() !== undefined;
    }
    // Holding: the first press types a space as always; its repeats, close together, start the recording.
    if (running) {
      this.waitForRelease(running);
      return true;
    }
    if (draft.trim() !== '') return false;
    const held = now - this.lastSpace < REPEAT_MS;
    this.lastSpace = now;
    if (!held) return false;
    this.host.clearLine();
    const started = this.begin();
    if (started) this.waitForRelease(started);
    return true;
  }

  /** The session ends: a recording that runs is thrown away, so the microphone is not left on. */
  dispose(): void {
    this.stopWaiting();
    this.recording?.cancel();
    this.recording = undefined;
  }

  /** Esc: throws a recording away. Returns false when none runs. */
  escape(): boolean {
    if (!this.recording) return false;
    this.stopWaiting();
    this.recording.cancel();
    this.recording = undefined;
    this.host.flash('The recording was thrown away.', 2000);
    return true;
  }

  /** Starts a recording, if there is a model to write it down and a program to record. */
  private begin(): Recording | undefined {
    if (!this.host.transcriber()) {
      this.host.say('Speech input needs a model that writes down speech: /config models.voice <model> (e.g. whisper-1), or check the model again with brain config check.');
      return undefined;
    }
    const spec = this.host.recorder();
    if (!spec) {
      this.host.say(`Nothing on this system can record from the microphone. ${recorderHint(process.platform)}`);
      return undefined;
    }
    this.recording = this.host.record(spec);
    this.host.flash(this.mode === 'hold' ? '● Recording… let go of Space to stop, Esc throws it away' : '● Recording… Space to stop, Esc throws it away', NOTE_MS);
    return this.recording;
  }

  /** The recording ends when no repeat of Space came for a moment: the key was let go. */
  private waitForRelease(recording: Recording): void {
    this.stopWaiting();
    this.release = setTimeout(() => void this.finish(recording), RELEASE_MS);
  }

  private stopWaiting(): void {
    clearTimeout(this.release);
    this.release = undefined;
  }

  /** Ends the recording and puts what was said into the line. */
  private async finish(recording: Recording): Promise<void> {
    const transcriber = this.host.transcriber();
    this.stopWaiting();
    this.recording = undefined;
    if (!transcriber) return recording.cancel();
    this.writing = true;
    this.host.flash('Writing down what you said…', NOTE_MS);
    try {
      const text = await transcriber(await recording.stop());
      this.host.flash(text ? '' : 'Nothing was heard.', 2000);
      if (text) this.host.deliver(text);
    } catch (err) {
      this.host.flash('', 1);
      this.host.say(`Speech input did not work: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    } finally {
      this.writing = false;
    }
  }
}
