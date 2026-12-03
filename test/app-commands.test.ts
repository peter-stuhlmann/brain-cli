import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS, HANDLERS } from '../src/commands.js';
import { Scheduler } from '../src/cron.js';
import { McpHub } from '../src/mcp.js';
import { StandingInstructions } from '../src/memory.js';
import { loadPlugins } from '../src/plugins.js';
import { newSessionId, saveSession } from '../src/session.js';
import { loadOutputStyles } from '../src/styles.js';
import { currentTheme, setTheme } from '../src/theme.js';
import { GLYPH } from '../src/ui.js';
import { fromMain, fromSubAgent } from './helpers.js';
import { mcpServer, workspace, type Workspace } from './support/app-kit.js';
import { startRepl, type ReplRun } from './support/app-repl.js';
import { inputRows } from './support/ui-screen.js';

/** The commands of the session, typed into the chat as a user does. */

let ws: Workspace;
let session: ReplRun | undefined;
const themeBefore = currentTheme();
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  if (session) {
    session.agent.stopAllBackground();
    session.tty.close();
    await session.done;
  }
  session = undefined;
  setTheme(themeBefore);
  await ws.close();
  // Removing the folder waits for programs that are still ending in it.
}, 40_000);

const start = (setup: Parameters<typeof startRepl>[1] = {}) => {
  session = startRepl(ws, setup);
  return session;
};
/** How often a text stands on the screen. */
const occurrences = (screen: string, text: string | RegExp) => (typeof text === 'string' ? screen.split(text).length - 1 : (screen.match(new RegExp(text.source, `${text.flags.replace('g', '')}g`)) ?? []).length);
/** Waits until a text stands once more on the screen than it did when `before` was read. */
const waitForMore = async (s: ReplRun, text: string | RegExp, before: string) => {
  const had = occurrences(before, text);
  await s.tty.waitFor((screen) => occurrences(screen, text) > had);
};
/** Types a line and, with shows, waits until that text appears (once more than it was there before). */
const run = async (s: ReplRun, line: string, shows?: string | RegExp) => {
  const before = await s.tty.screen();
  await s.say(line);
  if (shows) await waitForMore(s, shows, before);
};
/** Waits until the input line holds exactly `text`. */
const inputIs = (s: ReplRun, text: string) => s.tty.waitFor((screen) => inputRows(screen).some((row) => row.trim() === `${GLYPH.prompt} ${text}`.trim()), undefined, () => s.tty.view());
const usage = { requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0 };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

it('every command has something that does it', () => {
  expect(Object.keys(HANDLERS).sort()).toEqual(COMMANDS.map((command) => command.name).sort());
});

describe('the conversation', () => {
  it('/btw and /recap: nothing to ask, an answer, and no answer', async () => {
    ws.model.script = [{ text: 'On the side.' }, { status: 400, error: 'bad request' }, { text: 'Talked.' }, { text: 'We talked.' }, { status: 400, error: 'bad' }];
    const s = start();
    await s.ready();
    await run(s, '/btw', 'Ask something: /btw <question>');
    await run(s, '/btw what time is it', 'On the side.');
    await run(s, '/btw again', 'No answer:');
    await run(s, '/recap', 'There is nothing to sum up yet.');
    await run(s, 'hello', 'Talked.');
    await run(s, '/recap', 'We talked.');
    await run(s, '/recap', 'No summary:');
    await s.leave();
  });

  it('/compact: nothing yet, or a summary', async () => {
    ws.model.script = [{ text: 'An answer.' }, { text: 'The summary of it all.' }];
    const s = start();
    await s.ready();
    await run(s, '/compact', 'There is nothing to summarize yet.');
    await run(s, 'tell me', 'An answer.');
    await run(s, '/compact the decisions', 'Summarized the conversation to save space');
    expect(JSON.stringify(ws.model.lastMessages)).toContain('the decisions');
    await s.leave();
  });

  it('/paste: the image of the clipboard, or that there is none', async () => {
    const s = start({ repl: { clipboard: async () => undefined } });
    await s.ready();
    await run(s, '/paste', 'The clipboard holds no image.');
    await s.leave();
  });

  it('/export: into the clipboard, into a file from the menu, or nothing', async () => {
    const pause = () => new Promise((done) => setTimeout(done, 900));
    ws.model.script = [{ text: 'Exported answer.' }];
    const copied: string[] = [];
    let reachable = true;
    const s = start({ repl: { copy: async (text) => (copied.push(text), reachable) } });
    await s.ready();
    await run(s, '/export', 'There is nothing to export yet.');
    await run(s, 'something to export', 'Exported answer.');
    await run(s, '/export', 'Export the conversation');
    // A letter right after sending is not an answer: the next message may be on its way. A moment later it is.
    await s.tty.press('c');
    expect(copied).toEqual([]);
    await pause();
    await s.tty.press('c');
    await s.tty.waitFor('Copied the conversation.');
    expect(copied[0]).toContain('> something to export');
    reachable = false;
    await run(s, '/export', 'Export the conversation');
    await pause();
    await s.tty.press('c');
    await s.tty.waitFor('The clipboard could not be reached.');
    await run(s, '/export', 'Export the conversation');
    await s.tty.press('escape');
    await run(s, '/export', 'Export the conversation');
    await pause();
    await s.tty.press('s');
    await s.tty.waitFor('Type the name of the file after /export and press Enter.');
    await inputIs(s, '/export');
    await s.say('out/talk.txt');
    await s.tty.waitFor(`Saved the conversation to ${join('out', 'talk.txt')}.`);
    expect(readFileSync(join(ws.dir, 'out', 'talk.txt'), 'utf8')).toContain('Exported answer.');
    const outside = join(ws.dir, '..', `brain-app-export-${process.pid}.txt`);
    await run(s, `/export ${outside}`, `Saved the conversation to ${outside}.`);
    await s.leave();
  });

  it('/rename: a name typed after it, or the command back in the input line to type one', async () => {
    const s = start();
    await s.ready();
    await run(s, '/rename', 'Type the name after /rename and press Enter.');
    await s.say('my talk');
    await s.tty.waitFor('This conversation is called "my talk".');
    expect(s.agent.name).toBe('my talk');
    await s.leave();
  });

  it('/resume: another conversation of the folder, chosen from a menu', async () => {
    const id = newSessionId();
    saveSession({ id, cwd: ws.dir, created: new Date().toISOString(), updated: new Date().toISOString(), title: 'earlier work', model: 'm', messages: [{ role: 'user', content: 'old question' }, { role: 'assistant', content: 'the old answer' }], usage });
    const s = start({ repl: { answersOnScreen: true } });
    await s.ready();
    await run(s, '/resume', 'Continue which conversation?');
    await s.tty.press('escape');
    await run(s, '/continue', 'Continue which conversation?');
    await s.tty.press('enter');
    await s.tty.waitFor('the old answer');
    expect(s.agent.sessionId).toBe(id);
    await s.leave();
  });

  /** A session in which the model changed a.txt; `menu(key)` opens /rewind, takes the message and presses `key`. */
  async function changedFile(script: Array<{ text?: string; status?: number; error?: string }> = []) {
    ws.model.script = [{ tool: { name: 'read_file', args: { path: 'a.txt' } } }, { tool: { name: 'write_file', args: { path: 'a.txt', content: 'changed' } } }, { text: 'Wrote it.' }, ...script];
    writeFileSync(join(ws.dir, 'a.txt'), 'original');
    const s = start({ yes: true });
    await s.ready();
    await run(s, 'change a.txt', 'Wrote it.');
    const menu = async (key: string) => {
      await run(s, '/rewind', 'Go back to the state before which message?');
      const before = await s.tty.screen();
      await s.tty.press('enter');
      await waitForMore(s, 'What should be put back?', before);
      await s.tty.press(key);
    };
    return { s, menu };
  }

  it('/rewind: nothing chosen, never mind, or the code alone', async () => {
    const { s, menu } = await changedFile();
    await run(s, '/rewind', 'Go back to the state before which message?');
    await s.tty.press('escape');
    await menu('n');
    await menu('o');
    await s.tty.waitFor('Commands that the model ran are not undone, only its file changes.');
    expect(readFileSync(join(ws.dir, 'a.txt'), 'utf8')).toBe('original');
    await s.leave();
  });

  it('/rewind: summaries from a message on, or up to it, and one that fails', async () => {
    const { s, menu } = await changedFile([{ status: 400, error: 'cannot summarize' }, { text: 'Summary of the later part.' }]);
    await menu('u');
    await menu('s');
    await s.tty.waitFor('Could not summarize:');
    await menu('s');
    await s.tty.waitFor('The messages from there on are a summary now.');
    await s.leave();
  });

  it('/rewind of code and conversation together', async () => {
    ws.model.script = [{ tool: { name: 'write_file', args: { path: 'b.txt', content: 'new' } } }, { text: 'Made b.' }];
    const s = start({ yes: true });
    await s.ready();
    await run(s, 'make b.txt', 'Made b.');
    await run(s, '/rewind', 'Go back to the state before which message?');
    await s.tty.press('enter');
    await s.tty.waitFor('Restore the code and the conversation');
    await s.tty.press('b');
    await s.tty.waitFor('Put back 1 file:');
    await inputIs(s, 'make b.txt');
    expect(existsSync(join(ws.dir, 'b.txt'))).toBe(false);
    await s.tty.press('ctrl+c');
    await s.leave();
  });

  it('/loop: without a scheduler, listing, stopping, an interval brain rounds, and too many jobs', async () => {
    const none = start();
    await none.ready();
    await run(none, '/loop 5m x', 'Scheduled prompts are not available in this session.');
    await none.leave();
    none.tty.close();
    session = undefined;
    const scheduler = new Scheduler({ maxJobs: 2 });
    scheduler.create({ cron: '0 9 * * *', prompt: 'once in the morning', recurring: false });
    ws.model.script = [{ text: 'Looked.' }, { text: 'Looked again.' }];
    const s = start({ repl: { scheduler } });
    await s.ready();
    await run(s, '/loop', 'once in the morning');
    await s.tty.waitFor('(once)');
    await run(s, '/loop 7m check the build', 'is not possible exactly');
    await s.tty.waitFor('Looked.');
    await run(s, '/loop 5m', 'Say what to send: /loop [interval] <prompt>');
    await run(s, '/loop 10m one more', 'There are already 2 jobs');
    await run(s, '/loop stop job1', 'Stopped job1.');
    await run(s, '/loop stop', 'Stopped job2.');
    await run(s, '/loop stop', 'Nothing was scheduled.');
    await run(s, '/loop ls', 'Nothing is scheduled.');
    await s.leave();
  });

  it('/subtask, /tasks and /stop: what runs in the background', async () => {
    ws.model.script = [{ text: 'still working', delayMs: 30_000, when: fromSubAgent }];
    const scheduler = new Scheduler();
    const s = start({ yes: true, repl: { scheduler } });
    await s.ready();
    await run(s, '/tasks', 'Nothing is running in the background.');
    await run(s, '/subtask', 'Say what to do: /subtask <task>');
    await run(s, '/subtask look around the folder', 'task1');
    await run(s, '/tasks stop', 'Say which one to stop: /tasks stop <id>');
    await run(s, '/tasks stop nothing', 'Nothing with the id "nothing" is running in the background.');
    scheduler.create({ cron: '0 9 * * *', prompt: 'morning look' });
    await run(s, '/jobs', 'sub-agent (general)');
    await s.tty.waitFor('/tasks stop <id> stops one of them.');
    await s.tty.waitFor('scheduled');
    await run(s, '/tasks stop task1', 'Stopped task1.');
    await run(s, '/stop', 'Nothing runs in the background.');
    await s.leave();
  });

  it('/stop counts what it stops', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'node -e "setTimeout(() => {}, 30000)"', background: true } }, when: fromMain }, { text: 'Left it running.', when: fromMain }, { text: 'busy', delayMs: 30_000, when: fromSubAgent }];
    const s = start({ yes: true });
    await s.ready();
    await run(s, 'start something', 'Left it running.');
    await run(s, '/subtask wait', 'task1');
    await run(s, '/tasks', 'command:');
    await run(s, '/stop', 'Stopped 1 sub-agent and 1 command.');
    await s.leave();
  });

  it('/todos: the task list of the model', async () => {
    ws.model.script = [{ tool: { name: 'todo_write', args: { todos: [{ content: 'Test everything', status: 'pending' }] } } }, { text: 'Planned.' }];
    const s = start({ yes: true });
    await s.ready();
    await run(s, '/todos', 'The model has no task list at the moment.');
    await run(s, 'plan it', 'Planned.');
    await run(s, '/todos', 'Test everything');
    await s.leave();
  });
});

describe('settings of the session', () => {
  it('/config changes what takes effect at once', async () => {
    const styles = loadOutputStyles(ws.dir).styles;
    const s = start({ repl: { styles, settings: {} } });
    await s.ready();
    await run(s, '/config theme light', 'theme is "light" now.');
    expect(currentTheme()).toBe('light');
    await run(s, '/config theme default', 'theme is back to its default (dark).');
    await run(s, '/config editorMode vim', 'editorMode is "vim" now.');
    expect(s.tty.term.vim).toBe(true);
    await run(s, '/config editorMode normal', 'editorMode is "normal" now.');
    await run(s, '/config alwaysThinkingEnabled true', 'alwaysThinkingEnabled is true now.');
    expect(s.agent.thinking).toBe(true);
    await run(s, '/config alwaysThinkingEnabled false', 'alwaysThinkingEnabled is false now.');
    expect(s.agent.thinking).toBeUndefined();
    await run(s, '/config autoCompactEnabled false', 'autoCompactEnabled is false now.');
    expect(s.agent.autoCompact).toBe(false);
    await run(s, '/config outputStyle concise', 'outputStyle is "concise" now.');
    expect(s.agent.style?.name).toBe('concise');
    await run(s, '/config outputStyle default', 'outputStyle is back to its default');
    for (const [mode, expected] of [['plan', 'plan'], ['acceptEdits', 'edits'], ['dontAsk', 'ask'], ['bypassPermissions', 'ask']] as const) {
      await run(s, `/config permissions.defaultMode ${mode}`, `permissions.defaultMode is "${mode}" now.`);
      expect(s.approver.mode).toBe(expected);
    }
    expect(s.approver.autoApprove).toBe(true);
    await run(s, '/config nothing-like-it 1', 'There is no setting "nothing-like-it". /config lists them.');
    await run(s, '/config', 'Settings');
    await s.tty.waitFor(/permissions\.defaultMode\s+bypassPermissions/);
    await s.leave();
  });

  it('/model asks the endpoint for its models and offers those of the profiles', async () => {
    let answer = '{"data":[5,{"id":3},{"id":""},{"id":"listed-model"}]}';
    const server: Server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(answer));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
    try {
      ws.writeConfig({ profiles: { other: { provider: 'openai-compatible', model: 'from-a-profile', baseURL }, elsewhere: { provider: 'anthropic', model: 'not-offered' } } });
      process.env.BRAIN_APP_KEY = 'key-from-the-environment';
      const s = start({ agent: {} });
      s.agent.setProfile({ provider: 'openai-compatible', model: 'm', baseURL, apiKey: 'env:BRAIN_APP_KEY', fallbackModel: 'backup' });
      await s.ready();
      await run(s, '/model', 'Which model?');
      const screen = await s.tty.screen();
      expect(screen).toContain('listed-model');
      expect(screen).toContain('from-a-profile');
      expect(screen).toContain('backup');
      expect(screen).not.toContain('not-offered');
      await s.tty.press('escape');
      // Typed while the menu is still open, the next line would be taken as a choice in it.
      await s.tty.waitGone('Another one: type its name');
      answer = '{"data":"none"}';
      await run(s, '/model', 'Which model?');
      await s.tty.press('up', 'enter');
      await s.tty.waitFor('Type its name after /model and press Enter.');
      await s.tty.press('ctrl+c');
      answer = '[]';
      s.agent.setProfile({ ...s.agent.profile, apiKey: 'plain-key' });
      await run(s, '/model', 'Which model?');
      await s.tty.press('up', 'enter');
      await inputIs(s, '/model');
      await s.say('typed-model');
      await s.tty.waitFor('typed-model (openai-compatible');
      s.agent.setProfile({ provider: 'anthropic', model: 'claude', apiKey: 'k' });
      await run(s, '/model', 'Which model?');
      await s.tty.press('enter');
      await s.tty.waitFor('claude (anthropic');
      await s.leave();
    } finally {
      delete process.env.BRAIN_APP_KEY;
      server.close();
    }
  });

  it('/model tells the hooks after the switch', async () => {
    const s = start({ agent: { hooks: { PostModelSwitch: [{ command: 'echo switched-over' }] } } });
    await s.ready();
    await run(s, '/model other', 'm');
    await s.tty.waitFor('other (openai-compatible');
    await s.leave();
  });

  it('/profile lists the profiles, marks the one in use, and switches', async () => {
    const s0 = start();
    await s0.ready();
    await run(s0, '/profile', 'No profiles yet. Run `brain config` to create one.');
    await s0.leave();
    s0.tty.close();
    session = undefined;
    ws.writeConfig({ profiles: { fast: { provider: 'openai-compatible', model: 'quick', baseURL: ws.model.baseURL }, slow: { provider: 'openai-compatible', model: 'careful', baseURL: ws.model.baseURL } } });
    const s = start();
    s.agent.setProfile({ ...s.agent.profile, name: 'fast' });
    await s.ready();
    await run(s, '/profile', 'quick');
    await s.tty.waitFor('careful');
    await run(s, '/profile slow', 'slow: careful');
    await run(s, '/profile missing', 'missing');
    await s.leave();
  });

  it('/output-style: from the menu, a name it does not know, or nothing chosen', async () => {
    const s = start({ repl: { styles: loadOutputStyles(ws.dir).styles } });
    await s.ready();
    await run(s, '/output-style', 'How should answers be written?');
    await s.tty.press('escape');
    await run(s, '/output-style nothing-like-it', 'There is no output style "nothing-like-it".');
    await run(s, '/output-style', 'How should answers be written?');
    await s.tty.press('down', 'enter');
    await s.tty.waitFor('Saved for this project in .brain/settings.local.json.');
    await run(s, '/output-style default', 'Output style: default.');
    await s.leave();
    session = undefined;
    s.tty.close();
    const t = start();
    await t.ready();
    await run(t, '/output-style concise', 'There is no output style "concise". The styles: .');
    await t.leave();
  });

  it('/output-style still holds for the session when it cannot be saved', async () => {
    writeFileSync(join(ws.dir, '.brain'), 'a file where the folder should be');
    const s = start({ repl: { styles: loadOutputStyles(ws.dir).styles } });
    await s.ready();
    await run(s, '/output-style concise', 'Output style: concise.');
    expect(s.agent.style?.name).toBe('concise');
    await s.leave();
  });

  it('/theme: from the menu, by name, or one it does not know; /vim and saving that may fail', async () => {
    const s = start();
    await s.ready();
    await run(s, '/theme', 'Which colours?');
    await s.tty.press('escape');
    await run(s, '/theme', 'Which colours?');
    await s.tty.press('enter');
    await s.tty.waitFor('Theme:');
    await run(s, '/theme nothing-like-it', 'There is no theme "nothing-like-it".');
    await run(s, '/theme light', 'Theme: light.');
    await run(s, '/vim', 'Vim keys are on');
    mkdirSync(ws.configDir, { recursive: true });
    writeFileSync(join(ws.configDir, 'config.json'), '{ broken');
    await run(s, '/vim', 'Vim keys are off.');
    await run(s, '/theme dark', 'Theme: dark.');
    await s.leave();
  });

  it('/effort: from the menu, by name, or one it does not know', async () => {
    const s = start();
    await s.ready();
    await run(s, '/effort', 'How hard should the model think?');
    await s.tty.press('escape');
    await run(s, '/effort', 'How hard should the model think?');
    await s.tty.press('up', 'enter');
    await s.tty.waitFor('Effort: max.');
    await run(s, '/effort huge', 'Choose one of: none, minimal, low, medium, high, xhigh, max, auto.');
    await run(s, '/effort auto', 'Effort: auto (the model decides).');
    await s.leave();
  });

  it('/color, /mode, /plan, /yes and /tools', async () => {
    const s = start();
    await s.ready();
    await run(s, '/color pink', 'The input line is pink for this session.');
    await run(s, '/color nope', 'Choose one of: red, blue, green, yellow, purple, orange, pink, cyan, or default.');
    await run(s, '/color', 'The input line is in the usual colour for this session.');
    await run(s, '/color default', 'in the usual colour');
    await run(s, '/mode wild', 'Unknown mode "wild". Use one of: ask, edits, plan.');
    await run(s, '/mode edits', 'Mode: edits');
    await run(s, '/mode', 'Mode: edits');
    await run(s, '/plan', 'Mode: plan');
    ws.model.script = [{ text: 'A plan.' }];
    await run(s, '/plan the move', 'A plan.');
    expect(ws.model.lastUserMessage).toContain('Work out a plan for this, and present it with exit_plan_mode when it is ready: the move');
    await run(s, '/yes on', 'Everything is allowed without asking.');
    await run(s, '/yes off', 'brain asks before changes again.');
    await run(s, '/yes', 'brain asks before changes again.');
    await run(s, '/tools off', 'Tools are off.');
    await run(s, '/tools on', 'Tools are on.');
    s.agent.setProfile({ ...s.agent.profile, tools: false });
    await run(s, '/tools', 'Tools are off (the profile has "tools": false).');
    await s.leave();
  });

  it('/yes where the administrator switched it off', async () => {
    const s = start({ approval: { noYes: true } });
    await s.ready();
    await run(s, '/yes on', 'The administrator of this computer has switched this off.');
    await s.tty.waitFor('brain asks before changes again.');
    await s.leave();
  });

  it('/permissions: a rule needs words and must be one brain knows', async () => {
    const s = start();
    await s.ready();
    await run(s, '/permissions ask', 'Give the rule: /permissions ask <rule>');
    await run(s, '/permissions deny Read', '"Read" is no rule brain knows');
    await run(s, '/permissions ask shell:git push', 'Added "shell:git push" to the rules that always ask');
    await run(s, '/permissions deny web', 'Added "web" to the rules that forbid');
    await run(s, '/permissions', 'shell:git push');
    s.approver.dontAsk = true;
    await run(s, '/permissions', "Mode: don't ask (what is not allowed is refused)");
    s.approver.autoApprove = true;
    await run(s, '/permissions', 'Mode: everything is allowed');
    await s.leave();
  });

  it('/add-dir and /cd: "~" is the home folder; what is no folder is said', async () => {
    mkdirSync(join(ws.configDir, 'deeper'), { recursive: true });
    const s = start({ repl: { home: ws.configDir } });
    await s.ready();
    await run(s, '/add-dir', 'No further folders. /add-dir <folder> adds one.');
    await run(s, '/add-dir ~/deeper', `${join(ws.configDir, 'deeper')} counts as part of the project now`);
    await run(s, '/add-dir', `Further folders of the project: ${join(ws.configDir, 'deeper')}`);
    await run(s, '/add-dir ~/missing', `${join(ws.configDir, 'missing')} is not a folder.`);
    await run(s, '/cd', ws.dir);
    await run(s, '/cd ~', `The session works in ${ws.configDir} now.`);
    await run(s, '/cd nowhere', 'is not a folder.');
    await s.leave();
  });

  it('/statusline without a command asks the model to set one up', async () => {
    ws.model.script = [{ text: 'Set up.' }];
    const s = start();
    await s.ready();
    await run(s, '/statusline', 'Set up.');
    expect(ws.model.lastUserMessage).toContain('Set up a status line for brain');
    await run(s, '/statusline none', 'The status line command is switched off.');
    await s.leave();
  });
});

describe('what the session has', () => {
  it('/status: the version, the session, the mode, the effort, the settings, the files, MCP and the folders', async () => {
    ws.write('AGENTS.md', 'Rules.');
    const standing = new StandingInstructions(ws.dir);
    const hub = new McpHub({ cwd: ws.dir });
    await hub.connect({ calc: mcpServer(ws), broken: { command: process.execPath, args: ['-e', 'process.exit(1)'] } });
    try {
      const s = start({ repl: { standing, hub, version: '9.9.9', settingSources: ['the user', '--settings'] } });
      s.agent.name = 'named';
      await s.ready();
      await run(s, '/status', 'Status');
      const screen = await s.tty.screen();
      expect(screen).toMatch(/Version\s+9\.9\.9/);
      expect(screen).toMatch(/Session\s+\S+ \("named"\)/);
      expect(screen).toMatch(/Settings from\s+the user, --settings/);
      expect(screen).toMatch(/Instruction files\s+AGENTS\.md/);
      expect(screen).toMatch(/MCP\s+broken \(not connected\), calc \(connected\)/);
      s.agent.effort = 'low';
      s.approver.dontAsk = true;
      await run(s, '/status', /Effort\s+low/);
      s.agent.effort = undefined;
      s.agent.thinking = true;
      s.approver.autoApprove = true;
      await run(s, '/status', /Effort\s+thinking on/);
      await s.tty.waitFor(/Mode\s+everything is allowed without asking/);
      await s.leave();
    } finally {
      await hub.close();
    }
  });

  it('/status and /context without anything set', async () => {
    const s = start();
    await s.ready();
    await run(s, '/status', /Version\s+unknown/);
    const screen = await s.tty.screen();
    expect(screen).toMatch(/Settings from\s+the config/);
    expect(screen).toMatch(/Instruction files\s+none/);
    expect(screen).toMatch(/MCP\s+none/);
    expect(screen).toMatch(/Extra folders\s+none/);
    await run(s, '/context', 'The model is told');
    await s.tty.waitFor('and the conversation is summarized at 85%');
    s.agent.autoCompact = false;
    await run(s, '/context', 'summarizing on its own is switched off');
    await s.leave();
  });

  it('/hooks: none, or each with when it runs', async () => {
    const none = start();
    await none.ready();
    await run(none, '/hooks', 'No hooks run in this session.');
    await none.leave();
    none.tty.close();
    session = undefined;
    const s = start({ agent: { hooks: { PreToolUse: [{ command: 'echo a', matcher: 'shell', if: 'Bash(git *)', async: true, once: true }, { command: 'echo b', matcher: '*' }] } } });
    await s.ready();
    await run(s, '/hooks', 'Hooks');
    await s.tty.waitFor('(for shell, if Bash(git *), in the background, once)');
    await s.leave();
  });

  it('/mcp: a server in detail, one it does not know, and changes to one', async () => {
    const hub = new McpHub({ cwd: ws.dir });
    await hub.connect({ calc: mcpServer(ws), broken: { command: process.execPath, args: ['-e', 'process.exit(1)'] } });
    try {
      const s = start({ repl: { hub } });
      await s.ready();
      await run(s, '/mcp', 'calc');
      await s.tty.waitFor('2 tools · 22 resources · 2 prompts');
      await s.tty.waitFor('failed:');
      await run(s, '/mcp calc', 'Resources, to mention in a message:');
      await s.tty.waitFor('… 2 more');
      await s.tty.waitFor('@calc:note://{id}');
      await s.tty.waitFor('/mcp__calc__review <number>');
      await s.tty.waitFor('Prompts, to run as a command:');
      await run(s, '/mcp nothing', 'There is no MCP server "nothing".');
      await run(s, '/mcp reconnect', 'Say which server: /mcp reconnect <server>');
      await run(s, '/mcp disable calc', 'calc is switched off for this session.');
      await run(s, '/mcp enable calc', 'calc is connected: 2 tools.');
      await run(s, '/mcp reconnect broken', 'broken failed:');
      await run(s, '/mcp reconnect nothing', 'nothing');
      await s.leave();
    } finally {
      await hub.close();
    }
  });

  it('/mcp of a server with one tool and nothing else', async () => {
    const script = ws.write('one.mjs', [
      "import { createInterface } from 'node:readline';",
      "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      '  const m = JSON.parse(line);',
      "  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'one', version: '1' } } });",
      "  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'only', description: 'The only one', inputSchema: { type: 'object' } }] } });",
      "  else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } });",
      '});',
    ].join('\n'));
    const hub = new McpHub({ cwd: ws.dir });
    await hub.connect({ one: { command: process.execPath, args: [script] } });
    try {
      const s = start({ repl: { hub } });
      await s.ready();
      await run(s, '/mcp one', '1 tool');
      await s.tty.waitFor('The only one');
      await s.leave();
    } finally {
      await hub.close();
    }
  });

  it('/skills: none, and each with where it comes from and what it may do', async () => {
    const none = start();
    await none.ready();
    await run(none, '/skills', 'There are no skills yet.');
    await none.leave();
    none.tty.close();
    session = undefined;
    const { loadSkills } = await import('../src/skills.js');
    ws.write('.brain/skills/hidden/SKILL.md', '---\nname: hidden\ndescription: Only for the model.\nuser-invocable: false\n---\nx\n');
    ws.write('.brain/skills/manual/SKILL.md', '---\nname: manual\ndescription: Only for you.\ndisable-model-invocation: true\nallowed-tools: Bash\n---\nx\n');
    ws.write('.brain/skills/forked/SKILL.md', '---\nname: forked\ndescription: In a sub-agent.\ncontext: fork\nbackground: true\n---\nx\n');
    ws.write('.brain/skills/inline/SKILL.md', '---\nname: inline\ndescription: In a sub-agent, waiting.\ncontext: fork\n---\nx\n');
    const s = start({ agent: { skills: loadSkills(ws.dir).skills }, repl: { columns: () => 200 } });
    await s.ready();
    await run(s, '/skills', 'Skills');
    const screen = await s.tty.screen();
    expect(screen).toContain('only the model loads it');
    expect(screen).toContain('only you run it');
    expect(screen).toContain('allows itself: shell');
    expect(screen).toContain('worked on by a sub-agent in the background');
    expect(screen).toMatch(/worked on by a sub-agent$/m);
    await s.leave();
  });

  it('/plugins: none, or each with what it brings', async () => {
    const none = start();
    await none.ready();
    await run(none, '/plugins', 'No plugins are in use.');
    await none.leave();
    none.tty.close();
    session = undefined;
    ws.write('kit/.claude-plugin/plugin.json', JSON.stringify({ name: 'kit', version: '1.2.3', description: 'A kit of things' }));
    ws.write('kit/skills/hello/SKILL.md', '---\nname: hello\ndescription: Hello.\n---\nHello.\n');
    ws.write('bare/.claude-plugin/plugin.json', JSON.stringify({ name: 'bare' }));
    const plugins = loadPlugins([join(ws.dir, 'kit'), join(ws.dir, 'bare')], ws.dir).plugins;
    const s = start({ repl: { plugins } });
    await s.ready();
    await run(s, '/plugin', 'Plugins');
    const screen = await s.tty.screen();
    expect(screen).toContain('kit 1.2.3  A kit of things');
    expect(screen).toContain('brings nothing brain can use');
    await s.leave();
  });

  it('/agents: the list, with where each comes from; a new one, for the project or the user', async () => {
    ws.write('.brain/agents/mine.md', '---\nname: mine\ndescription: Mine.\n---\nYou are mine.\n');
    ws.write('kit/.claude-plugin/plugin.json', JSON.stringify({ name: 'kit' }));
    ws.write('kit/agents/helper.md', '---\nname: helper\ndescription: Helps.\n---\nYou help.\n');
    const { loadAgents, parseAgentsFlag } = await import('../src/agents.js');
    const plugins = loadPlugins([join(ws.dir, 'kit')], ws.dir).plugins;
    const agents = [...loadAgents(ws.dir, undefined, plugins).agents, ...parseAgentsFlag(JSON.stringify({ flagged: { description: 'From the flag.', prompt: 'x' } })).agents];
    const opened: string[] = [];
    let editorWorks = true;
    const s = start({ agent: { agents }, tty: { env: { TERM: 'xterm-256color', EDITOR: 'fake' }, runEditor: async (_command, file) => (opened.push(file), editorWorks) } });
    await s.ready();
    await run(s, '/agents', 'Sub-agents');
    const screen = await s.tty.screen();
    expect(screen).toContain('built in');
    expect(screen).toContain('yours, for this project');
    expect(screen).toContain('from the plugin kit');
    expect(screen).toContain('given with --agents');
    await run(s, '/agents new', 'Give it a name: /agents new <name> [user]');
    await run(s, '/agents new reviewer', 'Edited');
    expect(readFileSync(join(ws.dir, '.brain', 'agents', 'reviewer.md'), 'utf8')).toContain('You are reviewer.');
    editorWorks = false;
    await run(s, '/agents create reviewer', 'Fill it in with an editor;');
    await run(s, '/agents new personal user', 'personal.md');
    expect(opened.at(-1)).toBe(join(ws.configDir, 'agents', 'personal.md'));
    await s.leave();
  });

  it('/memory: the files to edit; opened in the editor, or how to edit them', async () => {
    ws.write('AGENTS.md', 'Project rules.');
    const memoryDir = join(ws.dir, 'notes');
    const standing = new StandingInstructions(ws.dir, { memoryDir });
    const opened: string[] = [];
    let editorWorks = true;
    const s = start({ repl: { standing }, tty: { env: { TERM: 'xterm-256color', EDITOR: 'fake' }, runEditor: async (_command, file) => (opened.push(file), editorWorks) } });
    await s.ready();
    await run(s, '/memory', 'Which file?');
    await s.tty.waitFor('the notes of the model');
    await s.tty.press('escape');
    await run(s, '/memory', 'Which file?');
    await s.tty.press('up', 'enter');
    await s.tty.waitFor('it applies from the next message on');
    expect(existsSync(join(memoryDir, 'MEMORY.md'))).toBe(true);
    editorWorks = false;
    await run(s, '/memory', 'Which file?');
    await s.tty.press('enter');
    await s.tty.waitFor('with an editor of your choice');
    await s.leave();
  });

  it('/memory without instruction files offers the new ones', async () => {
    const s = start({ tty: { env: { TERM: 'xterm-256color', EDITOR: 'fake' }, runEditor: async () => true } });
    await s.ready();
    await run(s, '/memory', 'Which file?');
    await s.tty.waitFor('for this project (new)');
    await s.tty.waitFor('yours, for every project (new)');
    await s.tty.press('enter');
    await s.tty.waitFor('it applies from the next message on');
    expect(existsSync(join(ws.configDir, 'AGENTS.md'))).toBe(true);
    await s.leave();
  });

  it('/diff: the files changed in this session, also one that was made and one that was removed', async () => {
    ws.model.script = [
      { tools: [{ name: 'write_file', args: { path: 'made.txt', content: 'new file' } }, { name: 'read_file', args: { path: 'gone.txt' } }] },
      { tool: { name: 'write_file', args: { path: 'gone.txt', content: 'changed' } } },
      { text: 'Done.' },
    ];
    writeFileSync(join(ws.dir, 'gone.txt'), 'before');
    const s = start({ yes: true });
    await s.ready();
    await run(s, '/diff', 'Nothing was changed in this session.');
    await run(s, 'change things', 'Done.');
    rmSync(join(ws.dir, 'gone.txt'));
    await s.say('/diff');
    await s.tty.waitFor(async (screen) => (await s.tty.alternate()) && screen.includes('1 - before'), undefined, () => s.tty.view());
    await s.tty.press('q');
    await s.leave();
  });

  it('/diff in a repository without changes', async () => {
    git(ws.dir, 'init', '-q');
    writeFileSync(join(ws.dir, 'x.txt'), 'x');
    git(ws.dir, 'add', '.');
    git(ws.dir, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'commit', '-q', '-m', 'one');
    const s = start();
    await s.ready();
    await run(s, '/diff', 'There are no uncommitted changes, and nothing was changed in this session.');
    await s.leave();
  });

  it('/doctor, /usage, /sandbox, /ide, /keybindings, /terminal-setup and /reload-skills where the session gives none of them', async () => {
    ws.writeConfig({ profiles: {} });
    const s = start({ repl: { problems: ['a plugin is broken'], languageServers: [{ name: 'ts', command: 'no-such-language-server' }] } });
    await s.ready();
    await run(s, '/doctor', 'brain doctor');
    await s.tty.waitFor('a plugin is broken');
    await run(s, '/usage', 'Costs are in US dollars');
    await run(s, '/usage week', 'Usage: this week');
    await run(s, '/usage year', '/usage takes today, week, month, all.');
    await s.tty.waitFor('This session');
    await run(s, '/sandbox', 'Commands run without a sandbox, under the usual rules for asking.');
    await run(s, '/ide', 'There is no editor to connect to.');
    await run(s, '/keybindings', 'Key bindings are kept in');
    await run(s, '/terminal-setup', 'This session cannot set up the terminal.');
    await run(s, '/reload-skills', 'Nothing to read again in this session.');
    await s.leave();
  });

  it('/ide, /keybindings and /terminal-setup where the session gives them', async () => {
    const s = start({ repl: { ide: async () => 'Connected to Fake Code.', keybindings: async () => '/somewhere/keybindings.json', terminalSetup: () => ['Shift+Enter works now.'] } });
    await s.ready();
    await run(s, '/ide', 'Connected to Fake Code.');
    await run(s, '/keybindings', 'Your key bindings are in /somewhere/keybindings.json. They take effect when the file is saved.');
    await run(s, '/terminal-setup', 'Shift+Enter works now.');
    await s.leave();
  });
});

describe('names, skills and prompts', () => {
  it('a skill that cannot be used is said; one of the commands wins over a skill of the same name', async () => {
    const hub = new McpHub({ cwd: ws.dir });
    await hub.connect({ calc: mcpServer(ws) });
    try {
      const s = start({ repl: { hub } });
      await s.ready();
      await run(s, '/mcp__calc__review', 'Missing argument number.');
      await run(s, '/mcp__calc__nothing', 'There is no MCP prompt /mcp__calc__nothing.');
      await run(s, '/unknown-thing', 'Unknown command /unknown-thing. Type /help.');
      await run(s, '/re', '/re could mean');
      await s.leave();
    } finally {
      await hub.close();
    }
  });

  it('a prompt of an MCP server goes to the model with its image', async () => {
    const hub = new McpHub({ cwd: ws.dir });
    await hub.connect({ calc: mcpServer(ws) });
    ws.model.script = [{ text: 'Reviewed it.' }];
    try {
      const s = start({ repl: { hub } });
      await s.ready();
      await run(s, '/mcp__calc__review 7', 'Reviewed it.');
      expect(JSON.stringify(ws.model.lastMessages.at(-1)!.content)).toContain('image');
      await s.leave();
    } finally {
      await hub.close();
    }
  });

  it('a skill a sub-agent works on runs right away', async () => {
    const { loadSkills } = await import('../src/skills.js');
    ws.write('.brain/skills/away/SKILL.md', '---\nname: away\ndescription: Away.\ncontext: fork\n---\nDo it away.\n');
    ws.model.script = [{ text: 'Done by the sub-agent.', when: fromSubAgent }];
    const s = start({ yes: true, agent: { skills: loadSkills(ws.dir).skills } });
    await s.ready();
    await run(s, '/away', 'Done by the sub-agent.');
    await s.leave();
  });
});

describe('more of the commands', () => {
  it('/compact without a focus', async () => {
    ws.model.script = [{ text: 'An answer.' }, { text: 'The whole summary.' }];
    const s = start();
    await s.ready();
    await run(s, 'tell me', 'An answer.');
    await run(s, '/compact', 'Summarized the conversation to save space');
    expect(String(ws.model.lastMessages.at(-1)!.content)).not.toContain('focus');
    await s.leave();
  });

  it('/rewind: the messages before a later one become a summary', async () => {
    ws.model.script = [{ text: 'First answer.' }, { text: 'Second answer.' }, { text: 'Summary of the start.' }];
    const s = start();
    await s.ready();
    await run(s, 'first', 'First answer.');
    await run(s, 'second', 'Second answer.');
    await run(s, '/rewind', 'Go back to the state before which message?');
    const before = await s.tty.screen();
    await s.tty.press('enter');
    await waitForMore(s, 'What should be put back?', before);
    await s.tty.press('u');
    await s.tty.waitFor('The messages before it are a summary now.');
    await s.leave();
  });

  it('/status in a folder below the project shows the files outside it in full', async () => {
    ws.write('AGENTS.md', 'Rules.');
    ws.write('sub/x.txt', 'x');
    const standing = new StandingInstructions(ws.dir);
    // The files were read for the project; the session works below it.
    const s = start({ repl: { standing }, agent: { cwd: join(ws.dir, 'sub') } });
    await s.ready();
    await run(s, '/status', 'Status');
    await s.tty.waitFor(new RegExp(`Instruction files\\s+${join(ws.dir, 'AGENTS.md').replace(/[\\.]/g, '\\$&')}`));
    await s.leave();
  });

  it("/memory with the user's own file in use and none of the project", async () => {
    ws.write('.brain-config/AGENTS.md', 'My own rules.');
    const standing = new StandingInstructions(ws.dir);
    const s = start({ repl: { standing } });
    await s.ready();
    await run(s, '/memory', 'Which file?');
    const screen = await s.tty.screen();
    expect(screen).toContain('for this project (new)');
    expect(screen).not.toContain('yours, for every project (new)');
    await s.tty.press('escape');
    await s.leave();
  });

  it('/config shows a value that is an object as JSON', async () => {
    const s = start({ repl: { settings: { model: { odd: 1 } as unknown as string } } });
    await s.ready();
    await run(s, '/config', 'Settings');
    await s.tty.waitFor('{"odd":1}');
    await s.leave();
  });

  it('/resume shows a named conversation with its name', async () => {
    saveSession({ id: newSessionId(), cwd: ws.dir, created: new Date().toISOString(), updated: new Date().toISOString(), title: 'the title', name: 'the-name', model: 'm', messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }], usage });
    const s = start();
    await s.ready();
    await run(s, '/resume', 'the-name: the title');
    await s.tty.press('escape');
    await s.leave();
  });
});