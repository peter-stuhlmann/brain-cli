import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import { runCommand } from '../src/commands.js';
import { resolveProfile } from '../src/config.js';
import { renderResult } from '../src/display.js';
import { ModelTiers } from '../src/model-tiers.js';
import type { Settings } from '../src/settings.js';
import { findRecorder, Recording, type RecorderSpec } from '../src/voice.js';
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
const isGuess = (request: (typeof ws.model.requests)[number]) => JSON.stringify(request.body).includes('Guess the message I will most likely send you next');
const guessRequests = () => ws.model.requests.filter(isGuess);
/** What the user sent last, as the model received it. Not `lastUserMessage`: the next guess may already be asked for. */
const lastSent = () => String(ws.model.requests.filter((request) => !isGuess(request)).at(-1)?.body.messages.filter((message) => message.role === 'user').at(-1)?.content);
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

describe('models', () => {
  it('/config sets the model of a size, says at once when it cannot be used, and /status shows it', async () => {
    const settings: Settings = {};
    const tiers = new ModelTiers(
      () => settings.models,
      (name) => {
        throw new Error(`Profile "${name}" not found.`);
      },
    );
    ws.model.script = [{ text: 'Answer.' }];
    const s = start({ repl: { settings }, agent: { tiers } });
    await s.ready();
    await s.say('/config models.small @gone');
    await s.tty.waitFor('The model for small work is not used: Profile "gone" not found.');
    await s.say('/config models.small tiny');
    await s.tty.waitFor('models.small is "tiny" now.');
    await s.say('/status');
    await s.tty.waitFor(/Small work\s+tiny/);
    expect(await s.tty.screen()).toMatch(/Medium work\s+the model of the conversation/);
    await s.say('/btw which one?');
    await s.tty.waitFor('Answer.');
    expect(ws.model.requests.at(-1)?.body.model).toBe('tiny');
    await s.say('/config models.small default');
    await s.tty.waitFor('models.small is back to its default (the model of the conversation).');
    await s.leave();
  });
});

describe('speech input', () => {
  /** A recorder that writes its file when its input ends, as the one of Windows does. */
  const nodeRecorder: RecorderSpec = {
    name: 'node',
    file: process.execPath,
    args: (out) => ['-e', `process.stdin.resume(); process.stdin.on('end', () => require('fs').writeFileSync(${JSON.stringify(out)}, 'RIFF-speech'));`],
    stop: { input: '\n' },
  };
  const hears = (profile: Agent['profile']) => ({ ...profile, capabilities: { [profile.model]: { audio: true } } });

  it('/voice switches it on and off, and says what is missing', async () => {
    const settings: Settings = {};
    const s = start({ repl: { settings, recorder: () => undefined } });
    await s.ready();
    await s.say('/voice');
    await s.tty.waitFor('Speech input is on: hold Space on an empty input line while you talk, and let go to stop.');
    await s.tty.waitFor('But there is no model that writes down speech');
    await s.tty.waitFor('But nothing on this system can record from the microphone.');
    expect(settings.voice).toEqual({ enabled: true, mode: 'hold' });
    await s.say('/voice odd');
    await s.tty.waitFor('/voice takes hold, tap or off.');
    await s.say('/voice');
    await s.tty.waitFor('Speech input is off.');
    expect(settings.voice).toEqual({ enabled: false, mode: 'hold' });
    // Switched on again it takes the mode it had.
    settings.voice = { enabled: false, mode: 'tap' };
    await s.say('/voice');
    await s.tty.waitFor('tap Space on an empty input line to start');
    await s.say('/config voice.enabled false');
    await s.tty.waitFor('voice.enabled is false now.');
    // With it off, Space types a space.
    await s.tty.type('a b');
    await s.tty.waitFor((screen) => inputRows(screen).some((row) => row.includes(`${GLYPH.prompt} a b`)));
    await s.tty.press('ctrl+u');
    await s.leave();
  });

  it('tap: Space starts and ends the recording, and what the model of the conversation heard goes into the line', async () => {
    const settings: Settings = { voice: { enabled: true, mode: 'tap' } };
    ws.model.script = [{ text: 'hello from my voice' }, { text: 'Answered.' }];
    const s = start({ repl: { settings, recorder: () => nodeRecorder } });
    s.agent.setProfile(hears(s.agent.profile));
    await s.ready();
    // With a model that hears and a program that records, /voice has nothing to warn about.
    await s.say('/voice tap');
    await s.tty.waitFor('Speech input is on: tap Space');
    expect(await s.tty.screen()).not.toContain('But ');
    await s.tty.press('space');
    await s.tty.waitFor('● Recording… Space to stop, Esc throws it away');
    await s.tty.press('space');
    await s.tty.waitFor((screen) => inputRows(screen).some((row) => row.includes(`${GLYPH.prompt} hello from my voice`)));
    expect(JSON.stringify(ws.model.requests[0]!.body.messages)).toContain('input_audio');
    await s.tty.press('enter');
    await s.tty.waitFor('Answered.');
    // Esc throws a recording away.
    await s.tty.press('space');
    await s.tty.waitFor('● Recording…');
    await s.tty.press('escape');
    await s.tty.waitFor('The recording was thrown away.');
    // Ctrl+C does that too, and does nothing else then. The note of the new recording takes the place of the last one.
    await s.tty.press('space');
    await s.tty.waitFor('● Recording…');
    await s.tty.press('ctrl+c');
    await s.tty.waitFor('The recording was thrown away.');
    expect(await s.tty.screen()).not.toContain('Ctrl+C again');
    expect(ws.model.requests).toHaveLength(2);
    await s.leave();
  });

  it('with autoSubmit what was said is sent at once; /config switches the mode', async () => {
    const settings: Settings = { voice: { enabled: true, mode: 'hold', autoSubmit: true } };
    ws.model.script = [{ text: 'send this' }, { text: 'Sent.' }];
    const s = start({ repl: { settings, recorder: () => nodeRecorder } });
    s.agent.setProfile(hears(s.agent.profile));
    await s.ready();
    await s.say('/config voice.mode tap');
    await s.tty.waitFor('voice.mode is "tap" now.');
    await s.tty.press('space');
    await s.tty.waitFor('● Recording…');
    await s.tty.press('space');
    await s.tty.waitFor('Sent.');
    expect(lastSent()).toContain('send this');
    await s.leave();
  });

  it('hold: repeats of a held Space start the recording, and letting go ends it', async () => {
    const settings: Settings = { voice: { enabled: true, mode: 'hold' } };
    ws.model.script = [{ text: 'held words' }];
    // A stand-in records, so no microphone is used.
    const recorded: string[] = [];
    const record = (spec: RecorderSpec) => {
      recorded.push(spec.name);
      return Recording.start(nodeRecorder);
    };
    const s = start({ repl: { settings, record, recorder: () => nodeRecorder } });
    s.agent.setProfile(hears(s.agent.profile));
    await s.ready();
    await s.tty.press('space', 'space', 'space');
    await s.tty.waitFor('● Recording… let go of Space to stop');
    await s.tty.waitFor((screen) => inputRows(screen).some((row) => row.includes(`${GLYPH.prompt} held words`)));
    expect(recorded).toHaveLength(1);
    await s.tty.press('ctrl+u');
    // Without a model that writes down speech it says so, and nothing is recorded.
    s.agent.setProfile({ ...s.agent.profile, capabilities: {} });
    await s.tty.press('space', 'space');
    await s.tty.waitFor('Speech input needs a model that writes down speech');
    expect(recorded).toHaveLength(1);
    await s.leave();
  });

  it('/voice looks for the program that records when the session names none', async () => {
    const s = start();
    await s.ready();
    await s.say('/voice tap');
    await s.tty.waitFor('Speech input is on: tap Space');
    expect((await s.tty.screen()).includes('nothing on this system can record')).toBe(findRecorder() === undefined);
    await s.say('/config voice.enabled true');
    await s.tty.waitFor('voice.enabled is true now.');
    await s.leave();
  });

  it('outside an interactive session there is none', async () => {
    const { term, logs } = silentTerminal();
    const profile = resolveProfile({ profiles: {} }, { baseURL: ws.model.baseURL, model: 'm' }, {});
    const approver = new Approver(term, { yes: true });
    const agent = new Agent(profile, { term, approver, cwd: ws.dir, maxSteps: 5, tools: true });
    await runCommand('/voice', { agent, approver, term, pasteImage: async () => undefined, copy: async () => false }, new AbortController().signal);
    expect(logs.join('\n')).toContain('Speech input works in an interactive session only.');
    await runCommand('/config voice.enabled true', { agent, approver, term, pasteImage: async () => undefined, copy: async () => false }, new AbortController().signal);
    expect(logs.join('\n')).toContain('voice.enabled is true now.');
    expect(agent.transcriber).toBeUndefined();
    agent.setProfile(hears(agent.profile));
    expect(agent.transcriber).toBeDefined();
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
    expect(lastSent()).toContain('Run the tests');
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
