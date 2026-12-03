import { asPermissionMode, PERMISSION_MODES } from './agents.js';
import { knownModels, switchModel } from './commands-settings.js';
import { asEffort, EFFORTS } from './config.js';
import { ControlError, type ControlTarget, type SessionStatus } from './remote.js';
import type { SessionSetup } from './startup.js';
import { permissionModeInForce } from './startup-settings.js';
import { recorderHint, Recording, type RecorderSpec } from './voice.js';

/**
 * What the requests of a program at the other end of the stream (the chat window of the
 * editor) act on in a session: its mode, model, effort, web tools and speech input, and the
 * conversation so far, for a window that loads again.
 */

/** The tools that reach the web, which the window switches on and off together. */
export const WEB_TOOLS = ['web_fetch', 'web_search'];

/** What the control of a session needs besides the session. */
export interface ControlOptions {
  /** Stops the work on the current message. */
  interrupt: () => void;
  /** Ends with the run: switching the model and writing down speech stop then. */
  signal: AbortSignal;
  /** The way to record from the microphone; undefined where nothing can. */
  findRecorder: () => RecorderSpec | undefined;
  /** The conversation as far as the program was told it is done (see `ControlTarget.history`). */
  history: () => unknown[];
}

/** The session as the requests of the program change it; `dispose` throws a recording away that still runs. */
export function sessionControl(session: Pick<SessionSetup, 'agent' | 'approver' | 'app'>, options: ControlOptions): ControlTarget & { dispose(): void } {
  const { agent, approver, app } = session;
  let recording: Recording | undefined;
  /** The switch of the model that runs, which the next one waits for. */
  let switching: Promise<unknown> = Promise.resolve();

  const cancelRecording = () => {
    recording?.cancel();
    recording = undefined;
  };

  const status = (): SessionStatus => {
    const offered = agent.toolNames;
    const web = WEB_TOOLS.some((name) => offered.includes(name)) ? 'on' : WEB_TOOLS.some((name) => agent.switchedOff.has(name)) ? 'off' : 'none';
    return {
      model: agent.profile.model,
      effort: agent.effort ?? 'auto',
      efforts: ['auto', ...EFFORTS],
      images: agent.seesImages,
      voice: agent.transcriber !== undefined && options.findRecorder() !== undefined,
      web,
    };
  };

  return {
    interrupt: options.interrupt,
    setMode: (wanted) => {
      const mode = asPermissionMode(wanted);
      if (!mode) throw new ControlError(`Unknown permission mode "${wanted}". Use one of: ${PERMISSION_MODES.join(', ')}.`);
      if (mode === 'bypassPermissions' && !approver.mayAllowEverything) throw new ControlError('Allowing everything without asking is switched off by an administrator.');
      approver.autoApprove = mode === 'bypassPermissions';
      approver.dontAsk = mode === 'dontAsk';
      approver.mode = mode === 'acceptEdits' ? 'edits' : mode === 'plan' ? 'plan' : 'ask';
      return permissionModeInForce(approver);
    },
    setModel: (model) => {
      // One after the other, in the order asked: the hooks of an earlier switch may take longer than those of a later one.
      const switched = switching.then(async () => {
        const kept = await switchModel(agent, { ...agent.profile, model }, options.signal);
        if (kept !== undefined) throw new ControlError(`A hook keeps the model as it is: ${kept}`);
      });
      switching = Promise.allSettled([switched]);
      return switched;
    },
    models: async () => ({ models: await knownModels(agent.profile), current: agent.profile.model }),
    setEffort: (wanted) => {
      const effort = asEffort(wanted);
      if (!effort && wanted.trim().toLowerCase() !== 'auto') throw new ControlError(`Unknown effort "${wanted}". Use one of: auto, ${EFFORTS.join(', ')}.`);
      agent.effort = effort;
    },
    setWeb: (on) => {
      // Tools the session does not have for another reason, such as --disallowedTools, stay as they are.
      if (status().web !== 'none') agent.switchTools(WEB_TOOLS, on);
    },
    status,
    history: options.history,
    startRecording: () => {
      if (recording) throw new ControlError('A recording runs already.');
      if (!agent.transcriber) throw new ControlError('Speech input needs a model that writes down speech: set models.voice (e.g. whisper-1), or check the model again with brain config check.');
      const spec = options.findRecorder();
      if (!spec) throw new ControlError(`Nothing on this system can record from the microphone. ${recorderHint(app.platform)}`);
      recording = Recording.start(spec, app.env);
    },
    stopRecording: async () => {
      const running = recording;
      recording = undefined;
      if (!running) throw new ControlError('No recording runs.');
      const transcriber = agent.transcriber;
      if (!transcriber) {
        running.cancel();
        throw new ControlError('The model that writes down speech is gone.');
      }
      return transcriber(await running.stop(), options.signal);
    },
    cancelRecording,
    dispose: cancelRecording,
  };
}
