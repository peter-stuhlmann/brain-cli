import { EventEmitter } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { silentWav } from '../src/capabilities.js';
import { findRecorder, isVoiceMode, recorderHint, Recording, VoiceInput, voiceModeOf, type RecorderSpec, type VoiceHost } from '../src/voice.js';

/** Speech input: the programs that record, a recording, and the keys at the input line. */

describe('the settings and the programs', () => {
  it('reads the mode from the settings: off unless switched on', () => {
    expect([voiceModeOf(undefined), voiceModeOf({}), voiceModeOf({ enabled: 'yes' }), voiceModeOf({ enabled: true }), voiceModeOf({ enabled: true, mode: 'tap' }), voiceModeOf({ enabled: true, mode: 'odd' })]).toEqual(['off', 'off', 'off', 'hold', 'tap', 'hold']);
    expect(['hold', 'tap', 'off'].map(isVoiceMode)).toEqual([true, true, false]);
  });

  it('records with PowerShell on Windows, and elsewhere with the first program that is there', () => {
    const windows = findRecorder('win32', () => false)!;
    expect([windows.file, windows.stop, windows.env?.('C:\\x.wav')]).toEqual(['powershell.exe', { input: '\n' }, { BRAIN_RECORD_FILE: 'C:\\x.wav' }]);
    expect(windows.args('x').at(-1)).toContain('winmm.dll');
    const only = (wanted: string) => (program: string) => program === wanted;
    expect(findRecorder('linux', only('arecord'))?.args('/t/a.wav')).toEqual(['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', '/t/a.wav']);
    expect(findRecorder('linux', only('rec'))).toMatchObject({ name: 'SoX (rec)', stop: 'interrupt' });
    expect(findRecorder('linux', only('ffmpeg'))?.args('/t/a.wav')).toEqual(['-loglevel', 'error', '-f', 'pulse', '-i', 'default', '-ac', '1', '-ar', '16000', '-y', '/t/a.wav']);
    expect(findRecorder('darwin', only('ffmpeg'))?.args('a.wav')).toContain('avfoundation');
    expect(findRecorder('darwin', only('rec'))?.args('a.wav')).toEqual(['-q', '-c', '1', '-r', '16000', '-b', '16', 'a.wav']);
    expect(findRecorder('linux', () => false)).toBeUndefined();
    expect(findRecorder('freebsd', only('nothing'))).toBeUndefined();
    expect(recorderHint('darwin')).toContain('brew install sox');
    expect(recorderHint('linux')).toContain('alsa-utils');
  });

  it('looks for the programs on the PATH by default', () => {
    expect(findRecorder('win32')?.file).toBe('powershell.exe');
    expect(findRecorder('linux')).toSatisfy((found: RecorderSpec | undefined) => found === undefined || ['arecord', 'rec', 'ffmpeg'].includes(found.file));
  });
});

/** A recorder that does what `behave` says when it is told to stop. */
function fakeProgram(behave: (child: ChildProcess & EventEmitter, out: string, how: string) => void) {
  const started: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const run = (file: string, args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
    started.push({ file, args, env });
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdin = new PassThrough();
    const out = args.at(-1)!;
    Object.assign(child, {
      stdin,
      stderr: new PassThrough(),
      kill: (signal?: string) => behave(child, out, signal ?? 'kill'),
    });
    stdin.on('finish', () => behave(child, out, 'input'));
    return child;
  };
  return { run, started };
}
const spec = (stop: RecorderSpec['stop']): RecorderSpec => ({ name: 'test recorder', file: 'rec', args: (out) => [out], env: (out) => ({ WHERE: out }), stop });
const saving = (child: ChildProcess & EventEmitter, out: string) => {
  writeFileSync(out, silentWav(0.1));
  child.emit('close', 0);
};

describe('a recording', () => {
  it('is told to stop on its input or by Ctrl+C, and gives the file it wrote, which is then removed', async () => {
    const program = fakeProgram(saving);
    const byInput = Recording.start(spec({ input: 'q' }), { HOME: 'h' }, program.run);
    expect(program.started[0]!.env).toMatchObject({ HOME: 'h', WHERE: program.started[0]!.args[0] });
    const audio = await byInput.stop();
    expect(audio.subarray(0, 4).toString()).toBe('RIFF');
    expect(existsSync(dirname(program.started[0]!.args[0]!))).toBe(false);
    const byKey = Recording.start({ ...spec('interrupt'), env: undefined }, {}, program.run);
    expect((await byKey.stop()).length).toBeGreaterThan(44);
  });

  it('says why a program recorded nothing, and stops one that does not end', async () => {
    const quiet = fakeProgram((child) => {
      child.stderr?.emit('data', Buffer.from('no microphone\nmore'));
      child.emit('close', 1);
    });
    await expect(Recording.start(spec('interrupt'), {}, quiet.run).stop()).rejects.toThrow('test recorder recorded nothing: no microphone');
    const missing = fakeProgram((child) => child.emit('error', new Error('')));
    await expect(Recording.start(spec('interrupt'), {}, missing.run).stop()).rejects.toThrow('test recorder recorded nothing.');
    const stuck = fakeProgram((child, out, how) => (how === 'kill' ? saving(child, out) : undefined));
    expect((await Recording.start(spec('interrupt'), {}, stuck.run, 20).stop()).length).toBeGreaterThan(0);
  });

  it('is thrown away with its folder', async () => {
    const program = fakeProgram((child) => child.emit('close', null));
    const recording = Recording.start(spec('interrupt'), {}, program.run);
    recording.cancel();
    await vi.waitFor(() => expect(existsSync(dirname(program.started[0]!.args[0]!))).toBe(false));
  });

  it('ends with brain, so the microphone is not left on, and forgets brain once it has ended', async () => {
    const kills: string[] = [];
    const program = fakeProgram((child, _out, how) => {
      kills.push(how);
      child.emit('close', null);
    });
    const exits = new EventEmitter();
    Recording.start(spec('interrupt'), {}, program.run, 20, exits);
    expect(exits.listenerCount('exit')).toBe(1);
    exits.emit('exit');
    expect(kills).toEqual(['kill']);
    // One that ended before brain does is no longer listened for.
    const done = Recording.start(spec('interrupt'), {}, program.run, 20, exits);
    done.cancel();
    await vi.waitFor(() => expect(exits.listenerCount('exit')).toBe(0));
  });

  it('runs a real program', async () => {
    // A recorder that writes the file when its input ends, as the one of Windows does.
    const node: RecorderSpec = {
      name: 'node',
      file: process.execPath,
      args: (out) => ['-e', `process.stdin.resume(); process.stdin.on('end', () => { require('fs').writeFileSync(${JSON.stringify(out)}, 'RIFF-test'); });`],
      stop: { input: '\n' },
    };
    expect((await Recording.start(node).stop()).toString()).toBe('RIFF-test');
  });
});

/** A session for speech input that records with a fake program and notes what it is told. */
function voiceHost(options: { transcriber?: VoiceHost['transcriber']; recorder?: RecorderSpec | undefined } = {}) {
  const notes: string[] = [];
  const said: string[] = [];
  const delivered: string[] = [];
  let cleared = 0;
  const program = fakeProgram(saving);
  const host: VoiceHost = {
    transcriber: options.transcriber ?? (() => async (audio) => `heard ${audio.length} bytes`),
    recorder: () => ('recorder' in options ? options.recorder : spec({ input: '\n' })),
    record: (recorder) => Recording.start(recorder, {}, program.run),
    flash: (text) => void notes.push(text),
    say: (text) => void said.push(text),
    deliver: (text) => void delivered.push(text),
    clearLine: () => void cleared++,
  };
  return { host, notes, said, delivered, cleared: () => cleared, program };
}

describe('the keys', () => {
  afterEach(() => vi.useRealTimers());

  it('off: Space types a space', () => {
    const { host } = voiceHost();
    expect(new VoiceInput(host).space('')).toBe(false);
  });

  it('tap: Space on an empty line starts, Space again ends, and what was said goes into the line', async () => {
    const session = voiceHost();
    const voice = new VoiceInput(session.host);
    voice.mode = 'tap';
    expect(voice.space('text')).toBe(false);
    expect(voice.space('')).toBe(true);
    expect(voice.recordingNow).toBe(true);
    expect(session.notes.at(-1)).toBe('● Recording… Space to stop, Esc throws it away');
    expect(voice.space('')).toBe(true);
    // While it writes down what was said, Space types a space again.
    expect(voice.space('')).toBe(false);
    await vi.waitFor(() => expect(session.delivered).toEqual([`heard ${silentWav(0.1).length} bytes`]));
    expect(session.notes).toContain('Writing down what you said…');
  });

  it('hold: repeats of Space close together start it, and it ends when they stop coming', async () => {
    const session = voiceHost();
    const voice = new VoiceInput(session.host);
    voice.mode = 'hold';
    expect(voice.space('', 1000)).toBe(false); // the first press types a space
    expect(voice.space('   ', 1500)).toBe(false); // too long after: still typing
    expect(voice.space('    ', 1550)).toBe(true); // a repeat: the key is held
    expect(session.cleared()).toBe(1);
    expect(session.notes.at(-1)).toBe('● Recording… let go of Space to stop, Esc throws it away');
    expect(voice.space('', 1580)).toBe(true);
    expect(voice.space('x', 1600)).toBe(true);
    await vi.waitFor(() => expect(session.delivered).toHaveLength(1));
    expect(voice.space('text', 5000)).toBe(false);
  });

  it('Esc throws a recording away; without one it does nothing', () => {
    const session = voiceHost();
    const voice = new VoiceInput(session.host);
    voice.mode = 'tap';
    expect(voice.escape()).toBe(false);
    voice.space('');
    expect(voice.escape()).toBe(true);
    expect(voice.recordingNow).toBe(false);
    expect(session.notes.at(-1)).toBe('The recording was thrown away.');
    voice.mode = 'hold';
    voice.space('', 0);
    voice.space('', 50);
    expect(voice.escape()).toBe(true);
  });

  it('throws a running recording away when the session ends, and stops waiting for a held Space', () => {
    const session = voiceHost();
    const voice = new VoiceInput(session.host);
    voice.dispose(); // nothing runs: nothing to do
    voice.mode = 'tap';
    voice.space('');
    expect(voice.recordingNow).toBe(true);
    voice.dispose();
    expect(voice.recordingNow).toBe(false);
    expect(voice.escape()).toBe(false);
    voice.mode = 'hold';
    voice.space('', 0);
    voice.space('', 50);
    expect(voice.recordingNow).toBe(true);
    voice.dispose();
    expect(voice.recordingNow).toBe(false);
  });

  it('says what is missing: a model that writes down speech, or a program that records', () => {
    const noModel = voiceHost({ transcriber: () => undefined });
    const tap = new VoiceInput(noModel.host);
    tap.mode = 'tap';
    expect(tap.space('')).toBe(false);
    expect(noModel.said[0]).toContain('Speech input needs a model that writes down speech: /config models.voice <model>');
    const noProgram = voiceHost({ recorder: undefined });
    const hold = new VoiceInput(noProgram.host);
    hold.mode = 'hold';
    hold.space('', 0);
    expect(hold.space(' ', 10)).toBe(true);
    expect(noProgram.said[0]).toContain('Nothing on this system can record from the microphone.');
    expect(hold.recordingNow).toBe(false);
  });

  it('says when nothing was heard, or writing it down failed', async () => {
    const answers: Array<() => Promise<string>> = [async () => '', async () => Promise.reject(new Error('the model refused\nmore')), async () => Promise.reject('no answer')];
    const session = voiceHost({ transcriber: () => () => answers.shift()!() });
    const voice = new VoiceInput(session.host);
    voice.mode = 'tap';
    for (let round = 0; round < 3; round++) {
      voice.space('');
      voice.space('');
      await vi.waitFor(() => expect(voice.space('')).toBe(true));
      voice.escape();
    }
    expect(session.notes).toContain('Nothing was heard.');
    expect(session.said).toEqual(['Speech input did not work: the model refused', 'Speech input did not work: no answer']);
    expect(session.delivered).toEqual([]);
  });

  it('a model that went away meanwhile ends the recording without writing anything down', async () => {
    let model: VoiceHost['transcriber'] = () => async () => 'x';
    const session = voiceHost({ transcriber: () => model() });
    const voice = new VoiceInput(session.host);
    voice.mode = 'tap';
    voice.space('');
    model = () => undefined;
    voice.space('');
    expect(voice.recordingNow).toBe(false);
    expect(session.delivered).toEqual([]);
  });
});
