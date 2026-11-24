import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import { runCommand } from '../src/commands.js';
import { resolveProfile } from '../src/config.js';
import { renderResult } from '../src/display.js';
import { listFiles } from '../src/tools/files.js';
import { GLYPH } from '../src/ui.js';
import { silentTerminal } from './helpers.js';
import { workspace, type Workspace } from './support/app-kit.js';
import { startRepl, type ReplRun } from './support/app-repl.js';
import { inputRows } from './support/ui-screen.js';

/**
 * The settings "verbose" (and --verbose), "respectGitignore" and "promptSuggestionEnabled": what
 * each of them changes in a session, from the start and when /config changes it.
 */

let ws: Workspace;
let session: ReplRun | undefined;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  if (session) {
    session.tty.close();
    await session.done;
  }
  session = undefined;
  await ws.close();
}, 40_000);

const start = (setup: Parameters<typeof startRepl>[1] = {}) => (session = startRepl(ws, setup));
const git = (...args: string[]) => execFileSync('git', args, { cwd: ws.dir, stdio: 'pipe' });
/** The requests for a guess at the next message. */
const guessRequests = () => ws.model.requests.filter((request) => JSON.stringify(request.body).includes('Guess the message I will most likely send you next'));
const until = async (check: () => boolean, ms = 15_000) => {
  for (const end = Date.now() + ms; !check(); ) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((done) => setTimeout(done, 10));
  }
};
const SUGGESTION = 'Tab takes the suggestion:';

describe('verbose', () => {
  it('shows the whole output of a tool below its call, not a summary; to-do lists stay as they are', () => {
    expect(renderResult('read_file', {}, '1\tone\n2\ttwo\n')).toBe(`  ${GLYPH.corner} 2 lines`);
    expect(renderResult('read_file', {}, '1\tone\n2\ttwo\n', true)).toBe(`  ${GLYPH.corner} 1\tone\n    2\ttwo`);
    expect(renderResult('shell', {}, '  \n', true)).toBe(`  ${GLYPH.corner} (no output)`);
    const todos = [{ content: 'Write it', status: 'pending' }];
    expect(renderResult('todo_write', { todos }, 'Task list updated.', true)).toBe(renderResult('todo_write', { todos }, 'Task list updated.'));
  });

  it('is off by default and can be switched on for an agent', () => {
    const { term } = silentTerminal();
    const profile = resolveProfile({ profiles: {} }, { baseURL: ws.model.baseURL, model: 'm' }, {});
    const agent = new Agent(profile, { term, approver: new Approver(term, { yes: true }), cwd: ws.dir, maxSteps: 5, tools: true });
    expect(agent.verbose).toBe(false);
    agent.verbose = true;
    expect(agent.verbose).toBe(true);
  });

  it('in a session the output of a tool is shown in full, and /config switches it', async () => {
    ws.write('notes.txt', 'alpha line\nbeta line\n');
    ws.model.script = [{ tool: { name: 'read_file', args: { path: 'notes.txt' } } }, { text: 'Read it.' }, { tool: { name: 'read_file', args: { path: 'notes.txt' } } }, { text: 'Read it again.' }];
    const s = start({ yes: true, agent: { verbose: true } });
    await s.ready();
    await s.say('read the notes');
    await s.tty.waitFor('Read it.');
    expect(await s.tty.screen()).toContain('beta line');
    await s.say('/config verbose false');
    await s.tty.waitFor('verbose is false now.');
    expect(s.agent.verbose).toBe(false);
    await s.say('read them again');
    await s.tty.waitFor('Read it again.');
    expect(await s.tty.screen()).toContain(`${GLYPH.corner} 2 lines`);
    await s.say('/config verbose true');
    await s.tty.waitFor('verbose is true now.');
    expect(s.agent.verbose).toBe(true);
    await s.leave();
  });
});

describe('respectGitignore', () => {
  it('listFiles leaves out what Git ignores, unless told not to', async () => {
    git('init', '-q');
    ws.write('.gitignore', 'ignored.txt\n.brain-config/\n');
    ws.write('kept.txt', 'kept');
    ws.write('ignored.txt', 'ignored');
    expect((await listFiles(ws.dir)).sort()).toEqual(['.gitignore', 'kept.txt']);
    expect(await listFiles(ws.dir, 50_000, false)).toContain('ignored.txt');
  });

  it('the "@" completion offers ignored files with the setting off, and /config switches it', async () => {
    git('init', '-q');
    ws.write('.gitignore', 'ignored-notes.txt\n');
    ws.write('ignored-notes.txt', 'ignored');
    const settings = { respectGitignore: false };
    const s = start({ repl: { settings } });
    await s.ready();
    await s.tty.type('@ignored');
    await s.tty.waitFor('ignored-notes.txt');
    await s.tty.press('ctrl+u');
    await s.say('/config respectGitignore true');
    await s.tty.waitFor('respectGitignore is true now.');
    expect(settings.respectGitignore).toBe(true);
    // The list is made again, without the ignored file; "@" then offers nothing for it.
    await s.tty.type('@ignored');
    await s.tty.waitFor((screen) => inputRows(screen).some((row) => row.includes('@ignored')));
    await s.tty.waitGone('ignored-notes.txt');
    await s.tty.press('ctrl+u');
    await s.leave();
  });

  it('/config changes it outside an interactive session too, where no file list is kept', async () => {
    const { term, logs } = silentTerminal();
    const profile = resolveProfile({ profiles: {} }, { baseURL: ws.model.baseURL, model: 'm' }, {});
    const approver = new Approver(term, { yes: true });
    const agent = new Agent(profile, { term, approver, cwd: ws.dir, maxSteps: 5, tools: true });
    await runCommand('/config respectGitignore false', { agent, approver, term, pasteImage: async () => undefined, copy: async () => false }, new AbortController().signal);
    expect(logs.join('\n')).toContain('respectGitignore is false now.');
  });
});

describe('promptSuggestionEnabled', () => {
  it('is off by default: no guess is asked for', async () => {
    ws.model.script = [{ text: 'First.' }, { text: 'Second.' }];
    const s = start();
    await s.ready();
    await s.say('one');
    await s.tty.waitFor('First.');
    await s.say('two');
    await s.tty.waitFor('Second.');
    await s.leave();
    expect(ws.model.requests).toHaveLength(2);
    expect(guessRequests()).toHaveLength(0);
  });

  it('after an answer it offers a guess under the empty input; Tab takes it, typing hides it', async () => {
    ws.model.script = [{ text: 'Answer one.' }, { text: '"Run the tests"\nand more' }, { text: 'Ran them.' }, { text: 'NONE' }];
    const s = start({ repl: { settings: { promptSuggestionEnabled: true } } });
    await s.ready();
    await s.say('hello');
    await s.tty.waitFor(`${SUGGESTION} Run the tests`);
    // While something is typed it is not offered.
    await s.tty.type('x');
    await s.tty.waitGone(SUGGESTION);
    await s.tty.press('backspace');
    await s.tty.waitFor(SUGGESTION);
    await s.tty.press('tab');
    await s.tty.waitFor((screen) => inputRows(screen).some((row) => row.includes(`${GLYPH.prompt} Run the tests`)));
    await s.tty.press('enter');
    await s.tty.waitFor('Ran them.');
    expect(ws.model.lastUserMessage).toContain('Run the tests');
    // "NONE" is no guess: nothing is offered.
    await until(() => guessRequests().length === 2);
    await s.tty.waitGone(SUGGESTION);
    await s.leave();
  });

  it('a guess that is too long, or a request that fails, offers nothing; a command asks for none', async () => {
    ws.model.script = [{ text: 'Answer one.' }, { text: 'x'.repeat(300) }, { text: 'Answer two.' }, { status: 500, error: 'broken' }];
    const s = start({ repl: { settings: { promptSuggestionEnabled: true } } });
    await s.ready();
    await s.say('one');
    await s.tty.waitFor('Answer one.');
    await until(() => guessRequests().length === 1);
    await s.say('two');
    await s.tty.waitFor('Answer two.');
    await until(() => guessRequests().length >= 2);
    await s.say('/config');
    await s.tty.waitFor('promptSuggestionEnabled');
    await s.leave();
    expect(await s.tty.screen()).not.toContain(SUGGESTION);
    expect(await s.tty.screen()).not.toContain('broken');
  });

  it('a guess still on its way is dropped when the next message is sent', async () => {
    ws.model.script = [{ text: 'Answer one.' }, { text: 'Too late', delayMs: 1_500 }, { text: 'Answer two.' }, { text: 'NONE' }];
    const s = start({ repl: { settings: { promptSuggestionEnabled: true } } });
    await s.ready();
    await s.say('one');
    await s.tty.waitFor('Answer one.');
    await until(() => guessRequests().length === 1);
    await s.say('two');
    await s.tty.waitFor('Answer two.');
    await new Promise((done) => setTimeout(done, 1_800));
    expect(await s.tty.screen()).not.toContain('Too late');
    await s.leave();
  });

  it('the agent guesses nothing before the conversation has started', async () => {
    const { term } = silentTerminal();
    const profile = resolveProfile({ profiles: {} }, { baseURL: ws.model.baseURL, model: 'm' }, {});
    const agent = new Agent(profile, { term, approver: new Approver(term, { yes: true }), cwd: ws.dir, maxSteps: 5, tools: true });
    expect(await agent.guessNext(new AbortController().signal)).toBe('');
    expect(ws.model.requests).toHaveLength(0);
  });
});
