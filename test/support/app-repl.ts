/**
 * The interactive session of src/repl.ts on the fake terminal, with a real Agent that talks to the
 * fake model of the workspace:
 *
 *   const s = startRepl(ws, { yes: true });
 *   await s.ready();
 *   await s.say('hello');                // types the line and presses Enter
 *   await s.tty.waitFor('the answer');
 *   await s.leave();                     // Ctrl+C twice, and the session is over
 */
import { Agent, type AgentOptions } from '../../src/agent.js';
import { Approver, type ApproverOptions } from '../../src/approval.js';
import { resolveProfile } from '../../src/config.js';
import { runRepl, type ReplOptions } from '../../src/repl.js';
import { GLYPH } from '../../src/ui.js';
import { PatientTty, type Workspace } from './app-kit.js';
import type { Tty, TtyOptions } from './ui-tty.js';

export interface ReplRun {
  tty: Tty;
  agent: Agent;
  approver: Approver;
  done: Promise<void>;
  /** Waits for the input line. */
  ready(): Promise<string>;
  /** Types a line and presses Enter. */
  say(line: string): Promise<void>;
  /** Ctrl+C twice; resolves when the session is over. */
  leave(): Promise<void>;
}

export interface ReplSetup {
  yes?: boolean;
  /** Further options of the approver, e.g. `noYes`. */
  approval?: ApproverOptions;
  agent?: Partial<AgentOptions>;
  repl?: Partial<ReplOptions>;
  tty?: TtyOptions;
  firstPrompt?: string;
}

export function startRepl(ws: Workspace, setup: ReplSetup = {}): ReplRun {
  const tty = new PatientTty({ cols: 160, rows: 40, ...setup.tty });
  tty.term.open();
  tty.term.chat = true;
  const approver = new Approver(tty.term, { yes: setup.yes ?? false, ...setup.approval });
  const profile = resolveProfile({ profiles: {} }, { baseURL: ws.model.baseURL, model: 'm' }, {});
  const agent = new Agent(profile, { term: tty.term, approver, cwd: ws.dir, maxSteps: 20, tools: true, ...setup.agent });
  // The system clipboard is never written in a test.
  const done = runRepl({ agent, approver, term: tty.term, home: ws.configDir, copy: async () => false, ...setup.repl }, setup.firstPrompt);
  return {
    tty,
    agent,
    approver,
    done,
    ready: () => tty.waitFor(GLYPH.prompt),
    say: async (line) => {
      await tty.type(line);
      await tty.press('enter');
    },
    leave: async () => {
      await tty.press('ctrl+c', 'ctrl+c');
      await done;
    },
  };
}
