import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import { Approver } from '../src/approval.js';
import { listOption, positiveInteger, textOrFile } from '../src/cli-options.js';
import { COMMANDS, describeEndpoint, describeProfile, recap, runCommand, statusLine, suggestFor, transcriptText, usageReport, type ReplContext } from '../src/commands.js';
import { screenWidth } from '../src/command-types.js';
import { SUMMARY_INTRO } from '../src/compact.js';
import { messageOf } from '../src/error-text.js';
import { IdeSession, type EditorLink } from '../src/ide-session.js';
import type { IdeInfo, IdeSelection } from '../src/ide.js';
import { resolveMainIO } from '../src/main-io.js';
import { McpHub, type McpPromptInfo } from '../src/mcp.js';
import { loadSkills } from '../src/skills.js';
import { usePermissionPromptTool } from '../src/startup-mcp.js';
import { silentTerminal } from './helpers.js';
import { mcpServer, workspace, type Workspace } from './support/app-kit.js';

/** The small parts of the program and its session, one by one. */

let ws: Workspace;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  await ws.close();
  // Removing the folder waits for programs that are still ending in it.
}, 40_000);

const newAgent = () => {
  const { term, logs } = silentTerminal();
  const approver = new Approver(term);
  const agent = new Agent({ provider: 'openai-compatible', model: 'model-name', baseURL: ws.model.baseURL }, { term, approver, cwd: ws.dir, maxSteps: 5, tools: true });
  return { agent, approver, term, logs };
};

describe('small helpers', () => {
  it('messageOf: the message of an Error, or the thing itself', () => {
    expect(messageOf(new Error('broken'))).toBe('broken');
    expect(messageOf('plain')).toBe('plain');
    expect(messageOf(42)).toBe('42');
  });

  it('listOption: lists separated by commas or spaces, keeping brackets together', () => {
    expect(listOption(['Bash(git status) Edit,Read', '', '  '])).toEqual(['Bash(git status)', 'Edit', 'Read']);
    expect(listOption(undefined)).toEqual([]);
  });

  it('positiveInteger and textOrFile', () => {
    expect(positiveInteger(undefined, '--x', 7)).toBe(7);
    expect(positiveInteger('3', '--x', 7)).toBe(3);
    expect(() => positiveInteger('1.5', '--x', 7)).toThrow('--x must be a positive whole number.');
    writeFileSync(join(ws.dir, 'text.txt'), 'from the file');
    expect(textOrFile('given', undefined, '--x-file', ws.dir)).toBe('given');
    expect(textOrFile(undefined, 'text.txt', '--x-file', ws.dir)).toBe('from the file');
    expect(() => textOrFile(undefined, 'missing.txt', '--x-file', ws.dir)).toThrow('--x-file cannot be read');
  });

  it('resolveMainIO: the real process, terminal and folder unless given', () => {
    const io = resolveMainIO();
    expect(io.stdin).toBe(process.stdin);
    expect(io.stdout).toBe(process.stdout);
    expect(io.stderr).toBe(process.stderr);
    expect(io.cwd).toBe(process.cwd());
    expect(io.env).toBe(process.env);
    expect(io.backgroundWaitMs).toBe(600_000);
    io.chdir(process.cwd());
    expect(typeof io.loadPolicy).toBe('function');
    expect(io.findSandbox()).toEqual(expect.any(Object));
    expect(io.columns()).toBeGreaterThan(0);
    const given = resolveMainIO({ cwd: ws.dir, home: ws.dir, backgroundWaitMs: 5 });
    expect([given.cwd, given.home, given.backgroundWaitMs]).toEqual([ws.dir, ws.dir, 5]);
  });

  it('screenWidth: what the session gives, or 80', () => {
    const { agent, approver, term } = newAgent();
    const context: ReplContext = { agent, approver, term, pasteImage: async () => undefined, copy: async () => false };
    expect(screenWidth(context)).toBe(80);
    expect(screenWidth({ ...context, columns: () => 120 })).toBe(120);
  });
});

describe('what the session shows about itself', () => {
  it('describeEndpoint and describeProfile', () => {
    expect(describeEndpoint({ provider: 'openai', model: 'm' })).toBe('openai · default endpoint');
    expect(describeEndpoint({ provider: 'azure', model: 'm', resourceName: 'res' })).toBe('azure · res');
    expect(describeEndpoint({ provider: 'bedrock', model: 'm', region: 'eu-central-1' })).toBe('bedrock · eu-central-1');
    expect(describeProfile({ provider: 'openai', model: 'm', name: 'main' })).toBe('main: m (openai · default endpoint)');
  });

  it('usageReport: for a span of time each model, the dearest first, and of the same cost the one with more input', () => {
    mkdirSync(ws.configDir, { recursive: true });
    const usage = (input: number, cost: number) => ({ requests: 1, input, cached: 0, cacheWrite: 0, output: 1, cost });
    const day = { 'small (openai)': usage(10, 1), 'large (openai)': usage(20, 1), 'dear (openai)': usage(5, 3) };
    writeFileSync(join(ws.configDir, 'usage.json'), JSON.stringify({ since: '2026-01-01T00:00:00.000Z', total: usage(35, 0), models: {}, days: { '2026-01-02': day } }));
    const report = usageReport(undefined, 'all');
    expect(report.indexOf('dear (openai)')).toBeLessThan(report.indexOf('large (openai)'));
    expect(report.indexOf('large (openai)')).toBeLessThan(report.indexOf('small (openai)'));
    expect(report).toContain('Tokens are counted since 2026-01-01, costs per day since 2026-01-02.');
  });

  it('statusLine: what is active, and less of it where there is less room', () => {
    const { agent, approver } = newAgent();
    expect(statusLine(agent, approver)).toBe('model-name · asks first · /help');
    agent.thinking = true;
    agent.goal = 'done';
    agent.contextTokens = 12_800;
    agent.usage = { requests: 1, input: 1000, cached: 0, cacheWrite: 0, output: 200 };
    expect(statusLine(agent, approver, 200)).toBe('model-name · asks first · thinking on · goal set · 10% context · 1.0k in · 200 out · /help');
    agent.effort = 'high';
    approver.dontAsk = true;
    expect(statusLine(agent, approver, 30)).toBe("model-name · doesn't ask");
    approver.autoApprove = true;
    expect(statusLine(agent, approver, 10)).toBe('allows everything');
    agent.toolsEnabled = false;
    expect(statusLine(agent, approver, 200)).toContain('chat only');
  });

  describe('recap', () => {
    const recapOf = (messages: ModelMessage[], onScreen = true) => {
      const { agent, term, logs } = newAgent();
      agent.messages = messages;
      recap(agent, term, onScreen);
      return logs;
    };

    it('the last request and the last answer; nothing where the answers go into a pipe', () => {
      expect(recapOf([{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }], false)).toEqual([]);
      expect(recapOf([{ role: 'user', content: 'one\ntwo\nthree\nfour\nfive' }, { role: 'assistant', content: [{ type: 'text', text: 'the answer' }] }])).toEqual(['USER: one\ntwo\nthree\nfour\n…', 'the answer']);
      expect(recapOf([{ role: 'assistant', content: 'only an answer' }])).toEqual(['only an answer']);
      expect(recapOf([{ role: 'user', content: [{ type: 'text', text: 'only a question' }, { type: 'image', image: 'x' }] }])).toEqual(['USER: only a question']);
      expect(recapOf([])).toEqual([]);
    });

    it('the summary, when nothing was said since the conversation was summarized', () => {
      expect(recapOf([{ role: 'user', content: `${SUMMARY_INTRO}\nWe did things.` }])).toEqual(['  The earlier messages were summarized:', 'We did things.']);
    });

    it('by default only when stdout is a terminal', () => {
      const { agent, term, logs } = newAgent();
      agent.messages = [{ role: 'assistant', content: 'an answer' }];
      recap(agent, term);
      expect(logs).toEqual(process.stdout.isTTY ? ['an answer'] : []);
    });
  });

  it('transcriptText: what was said, the calls and their results', () => {
    const messages: ModelMessage[] = [
      { role: 'system', content: 'left out' },
      { role: 'user', content: 'first\nquestion' },
      { role: 'user', content: '   ' },
      { role: 'assistant', content: 'plain answer' },
      { role: 'user', content: [{ type: 'text', text: 'second' }, { type: 'text', text: '  ' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'calling' }, { type: 'tool-call', toolCallId: '1', toolName: 'read_file', input: { path: 'a' } }, { type: 'tool-call', toolCallId: '2', toolName: 'list_dir', input: undefined }] },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: '1', toolName: 'read_file', output: { type: 'text', value: 'the   text' } },
          { type: 'tool-result', toolCallId: '2', toolName: 'list_dir', output: { type: 'json', value: { files: 1 } } },
          { type: 'tool-result', toolCallId: '3', toolName: 'x', output: { type: 'execution-denied' } },
          { type: 'tool-result', toolCallId: '4', toolName: 'y', output: { type: 'json', value: null } },
        ],
      },
    ];
    const text = transcriptText(messages);
    expect(text).toContain('> first\n> question');
    expect(text).toContain('plain answer');
    expect(text).toContain('> second');
    expect(text).toContain('read_file({"path":"a"})');
    expect(text).toContain('list_dir({})');
    expect(text).toContain('the text');
    expect(text).toContain('{"files":1}');
    expect(text).not.toContain('left out');
    expect(text.match(/""/g)).toHaveLength(2);
  });
});

describe('completions', () => {
  it('the values of every command that has some', () => {
    mkdirSync(ws.configDir, { recursive: true });
    writeFileSync(join(ws.configDir, 'config.json'), JSON.stringify({ profiles: { work: { provider: 'openai', model: 'x' } } }));
    for (const command of COMMANDS.filter((item) => item.options)) {
      const values = suggestFor(`/${command.name} `, []);
      expect(values.length, command.name).toBeGreaterThan(0);
      expect(values[0]!.value.startsWith(`/${command.name} `)).toBe(true);
    }
    expect(suggestFor('/profile ', []).map((item) => item.label)).toEqual(['work']);
    expect(suggestFor('/tools on', [])).toEqual([]);
    expect(suggestFor('/tools o n', [])).toEqual([]);
    expect(suggestFor('/help x', [])).toEqual([]);
  });

  it('skills with and without arguments, prompts with and without, and files ranked by how they match', () => {
    ws.write('.brain/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Deploys\nargument-hint: <where>\n---\nDeploy to $ARGUMENTS.\n');
    ws.write('.brain/skills/plain/SKILL.md', '---\nname: plain\ndescription: Plain\n---\nPlain.\n');
    ws.write('.brain/skills/hidden/SKILL.md', '---\nname: hidden\ndescription: Hidden\nuser-invocable: false\n---\nHidden.\n');
    ws.write('.brain/skills/help/SKILL.md', '---\nname: help\ndescription: Clashes with a command\n---\nHelp.\n');
    const skills = loadSkills(ws.dir).skills;
    const prompts: McpPromptInfo[] = [
      { name: 'review', command: 'mcp__gh__review', arguments: [{ name: 'n', required: true }], description: 'Reviews' },
      { name: 'status', command: 'mcp__gh__status', arguments: [] },
    ];
    const names = suggestFor('/', [], { resources: [], prompts, skills });
    expect(names.map((item) => item.value)).toEqual(expect.arrayContaining(['/deploy ', '/plain', '/mcp__gh__review ', '/mcp__gh__status']));
    expect(names.find((item) => item.value === '/mcp__gh__status')!.hint).toBe('status (MCP)');
    expect(names.some((item) => item.value.startsWith('/hidden'))).toBe(false);
    const files = ['src/app.ts', 'docs/app-notes.md', 'app.ts', 'lib/zapp.ts', 'other.txt'];
    expect(suggestFor('see @app', files, { resources: [{ mention: '@srv:app://1', hint: 'a resource' }], prompts: [] }).map((item) => item.label)).toEqual(['app.ts', 'src/app.ts', 'docs/app-notes.md', 'lib/zapp.ts', '@srv:app://1']);
    expect(suggestFor('see @srv', files, { resources: [{ mention: 'srv:app://1', hint: 'a resource' }], prompts: [] })).toEqual([{ value: 'see @srv:app://1', label: 'srv:app://1', hint: 'a resource' }]);
    expect(suggestFor('no mention', files)).toEqual([]);
    // Files that match as well and are as long come in the order of their names.
    expect(suggestFor('@', ['b.ts', 'a.ts']).map((item) => item.label)).toEqual(['a.ts', 'b.ts']);
    expect(suggestFor('(@SRC\\', files).map((item) => item.label)).toEqual(['src/app.ts']);
  });
});

describe('a command line that names no command', () => {
  it('"/" alone is no command', async () => {
    const { agent, approver, term, logs } = newAgent();
    expect(await runCommand('/', { agent, approver, term, pasteImage: async () => undefined, copy: async () => false }, new AbortController().signal)).toEqual({});
    expect(logs.join('\n')).toContain('Unknown command /. Type /help.');
  });
});

describe('the approval tool of --permission-prompt-tool', () => {
  it('is asked also about what happens outside a tool call', async () => {
    const hub = new McpHub({ cwd: ws.dir });
    await hub.connect({ perm: mcpServer(ws) });
    try {
      const { term } = silentTerminal();
      const approver = new Approver(term);
      usePermissionPromptTool(approver, hub, 'mcp__perm__approve');
      expect(await approver.promptTool!({ kind: 'web' }, undefined)).toEqual({ behavior: 'deny', message: 'not this one' });
      expect(await approver.promptTool!({ kind: 'edit', subject: 'x' }, { tool: 'write_file', input: { path: 'x' } })).toEqual({ behavior: 'allow' });
    } finally {
      await hub.close();
    }
  });
});

describe('the editor', () => {
  const info = (name: string, port: number): IdeInfo => ({ port, pid: 1, token: 't', ideName: name, workspaceFolders: [], file: `${port}.json` });
  /** A link to an editor that answers as told. */
  const link = (name: string, answers: { diff?: EditorLink['showDiff'] } = {}) => {
    const state = { closed: false, stopped: false, watcher: undefined as ((selection: IdeSelection) => void) | undefined };
    const fake: EditorLink = {
      info: info(name, 1),
      watchSelection: (listener) => {
        state.watcher = listener;
        return () => void (state.stopped = true);
      },
      showDiff: answers.diff ?? (async () => ({ outcome: 'accepted' })),
      diagnostics: async (file) => (file ? [{ file, line: 1, column: 2, severity: 'error', message: 'Broken here' }] : []),
      close: () => void (state.closed = true),
    };
    return { fake, state };
  };

  it('connects to the first editor that answers, and says when none does or none is open', async () => {
    const approver = new Approver(silentTerminal().term);
    const none = new IdeSession({ cwd: ws.dir, approver, refresh: () => undefined, addTools: () => undefined, find: () => [] });
    expect(await none.connect()).toContain('No editor with the brain extension is open for this folder.');
    const silent = new IdeSession({ cwd: ws.dir, approver, refresh: () => undefined, addTools: () => undefined, find: () => [info('A', 1)], connect: async () => { throw new Error('refused'); } });
    expect(await silent.connect()).toBe('The editor does not answer.');
    expect(silent.name).toBeUndefined();
    silent.close();
  });

  it('once connected: the selection, the tool for problems, and changes shown in the editor', async () => {
    const approver = new Approver(silentTerminal().term);
    let refreshed = 0;
    let tools: Record<string, { execute?: (input: { path?: string }, options: never) => unknown }> = {};
    const outcomes: Array<'accepted' | 'rejected' | 'closed' | Error> = ['accepted', 'rejected', 'closed', new Error('gone')];
    const signals: Array<AbortSignal | undefined> = [];
    const { fake, state } = link('Fake Code', {
      diff: async (_file, _proposed, options) => {
        signals.push(options?.signal);
        const next = outcomes.shift()!;
        if (next instanceof Error) throw next;
        return { outcome: next };
      },
    });
    const tried: string[] = [];
    const session = new IdeSession({
      cwd: ws.dir,
      approver,
      refresh: () => void refreshed++,
      addTools: (added) => void (tools = added as typeof tools),
      find: () => [info('Broken', 2), info('Fake Code', 1)],
      connect: async (which) => {
        tried.push(which.ideName);
        if (which.ideName === 'Broken') throw 'no answer';
        return fake;
      },
    });
    expect(await session.connect()).toContain('Connected to Fake Code: the model sees what you select there');
    expect(tried).toEqual(['Broken', 'Fake Code']);
    expect(await session.connect()).toBe('Connected to Fake Code.');
    expect(session.name).toBe('Fake Code');

    expect(session.context()).toEqual([]);
    expect(session.statusLines()).toEqual([]);
    state.watcher!({ file: join(ws.dir, 'a.ts'), openFiles: [] });
    expect(refreshed).toBe(1);
    expect(session.context()).toEqual([`In the editor the user has the file ${join(ws.dir, 'a.ts')} open.`]);
    expect(session.statusLines()).toEqual([]);
    state.watcher!({ file: join(ws.dir, 'a.ts'), text: 'const x = 1;', startLine: 3, endLine: 4, openFiles: [] });
    expect(session.context()[0]).toBe(`In the editor the user has selected lines 3-4 of ${join(ws.dir, 'a.ts')}:\nconst x = 1;`);
    expect(session.statusLines()[0]).toContain('2 lines selected in a.ts');
    state.watcher!({ text: 'without a file', openFiles: [] });
    expect(session.context()).toEqual([]);
    state.watcher!({ file: 'b.ts', text: 'x', openFiles: [] });
    expect(session.statusLines()[0]).toContain('1 lines selected in b.ts');

    const diagnostics = tools.ide_diagnostics!;
    expect(await diagnostics.execute!({ path: 'a.ts' }, undefined as never)).toContain('Broken here');
    expect(await diagnostics.execute!({}, undefined as never)).toBe('No problems.');

    // A stop of the turn reaches the editor, which then takes the change it shows back.
    const stop = new AbortController();
    expect(await approver.reviewInEditor!('src/a.ts', 'new', stop.signal)).toBe('accepted');
    expect(signals).toEqual([stop.signal]);
    expect(await approver.reviewInEditor!('src/a.ts', 'new')).toBe('rejected');
    expect(await approver.reviewInEditor!('src/a.ts', 'new')).toBeUndefined();
    expect(await approver.reviewInEditor!('src/a.ts', 'new')).toBeUndefined();

    session.close();
    expect(state).toMatchObject({ closed: true, stopped: true });
  });
});
