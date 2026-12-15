import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newSessionId, saveSession } from '../src/session.js';
import { LOGO, LOGO_WIDTH } from '../src/logo.js';
import { GLYPH } from '../src/ui.js';
import { mcpServer, startTty, workspace, type TtyRun, type Workspace } from './support/app-kit.js';

/** The interactive session in the fake terminal: the banner, the questions at the start, the status line, and the end. */

let ws: Workspace;
let session: TtyRun | undefined;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  session?.tty.close();
  session = undefined;
  await ws.close();
  // Removing the folder waits for programs that are still ending in it.
}, 40_000);

const start = (argv: string[], options: Parameters<typeof startTty>[1] = {}) => (session = startTty([...ws.endpoint(), ...argv], { cwd: ws.dir, env: ws.env({ TERM: 'xterm-256color' }), home: join(ws.dir, 'not-home'), tty: { cols: 220, rows: 50 }, ...options }));
const ready = (run: TtyRun) => run.tty.waitFor(GLYPH.prompt);
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const usage = { requests: 0, input: 0, cached: 0, cacheWrite: 0, output: 0 };

describe('the banner', () => {
  it('starts with the name in large letters where it fits on a line', async () => {
    const wide = start([]);
    expect(await ready(wide)).toContain(LOGO[4]);
    await wide.exit();
    const narrow = start([], { tty: { cols: LOGO_WIDTH, rows: 50 } });
    const screen = await ready(narrow);
    expect(screen).not.toContain(LOGO[4]!.slice(0, 20));
    expect(screen).toContain('brain');
    await narrow.exit();
  });

  it('shows the model, the folder and what the session has', async () => {
    const server = mcpServer(ws);
    ws.writeConfig({
      default: 'fake',
      profiles: { fake: { provider: 'openai-compatible', model: 'm', baseURL: ws.model.baseURL } },
      mcpServers: { calc: server },
      outputStyle: 'concise',
      effortLevel: 'high',
      models: { small: 'tiny', large: '@gone' },
      lspServers: { zz: { command: process.execPath, args: ['-e', 'process.stdin.resume()'], extensionToLanguage: { '.zz': 'zz' } } },
    });
    ws.write('.brain/agents/helper.md', '---\nname: helper\ndescription: Helps with everything.\n---\nYou help.\n');
    ws.write('.brain/skills/shout/SKILL.md', '---\nname: shout\ndescription: Shouts.\n---\nShout.\n');
    ws.write('AGENTS.md', 'Rules.');
    ws.write('plugins/kit/.claude-plugin/plugin.json', JSON.stringify({ name: 'kit' }));
    const run = start(['--profile', 'fake', '--plugin-dir', join(ws.dir, 'plugins', 'kit')], { loadPolicy: () => ({ companyAnnouncements: ['Be nice.'] }) });
    const screen = await ready(run);
    expect(screen).toMatch(/Model\s+m \(profile fake\) · effort high/);
    expect(screen).toMatch(new RegExp(`Provider\\s+openai-compatible · ${ws.model.baseURL.replace(/[.]/g, '\\.')}`));
    expect(screen).toMatch(/Models\s+small: tiny\s/);
    expect(screen).toContain('The model for large work is not used: Profile "gone" not found.');
    expect(screen).toMatch(/Tools\s+on · asks before changes/);
    expect(screen).toMatch(/MCP\s+calc · 2 tools/);
    expect(screen).toMatch(/LSP\s+zz/);
    expect(screen).toMatch(/Sub-agents\s+explore, plan, general, helper/);
    expect(screen).toMatch(/Skills\s+1 · \/skills lists them/);
    expect(screen).toMatch(/Plugins\s+kit/);
    expect(screen).toMatch(/Instructions\s+1 file · \/memory/);
    expect(screen).toMatch(/Style\s+concise/);
    expect(screen).toMatch(/Policy\s+this computer has settings made by its administrator/);
    expect(screen).toContain('! Be nice.');
    expect(await run.exit()).toBe(0);
  });

  it('the folder as "~" in the home folder and below it; the mode of the tools', async () => {
    const home = start(['--yes'], { home: ws.dir });
    const screen = await ready(home);
    expect(screen).toMatch(/Folder\s+~\s/);
    expect(screen).toMatch(/Tools\s+on · everything is allowed without asking/);
    await home.exit();
    home.tty.close();
    const below = start(['--permission-mode', 'dontAsk'], { home: join(ws.dir, '..') });
    const text = await ready(below);
    expect(text).toMatch(/Folder\s+~[\\/]brain-app-/);
    expect(text).toMatch(/Tools\s+on · don't ask: what is not allowed is refused/);
    await below.exit();
    below.tty.close();
    const plain = start(['--no-tools']);
    const off = await ready(plain);
    expect(off).toMatch(new RegExp(`Folder\\s+${ws.dir.replace(/[\\.]/g, '\\$&')}`));
    expect(off).toMatch(/Tools\s+off · plain chat/);
    await plain.exit();
  });

  it('the sandbox: on, without network or with; and where there is none', async () => {
    ws.writeConfig({ profiles: {}, sandbox: true });
    const on = start([], { findSandbox: () => ({ kind: 'bwrap' }) });
    expect(await ready(on)).toMatch(/Sandbox\s+on · commands write only inside this folder and have no network/);
    await on.tty.type('/sandbox');
    await on.tty.press('enter');
    await on.tty.waitFor('Commands run in a sandbox: they write only inside this folder and have no network, and need no approval.');
    await on.exit();
    on.tty.close();
    ws.writeConfig({ profiles: {}, sandbox: { network: true } });
    const net = start([], { findSandbox: () => ({ kind: 'bwrap' }) });
    const screen = await ready(net);
    expect(screen).toMatch(/Sandbox\s+on · commands write only inside this folder\s/);
    await net.tty.type('/sandbox');
    await net.tty.press('enter');
    await net.tty.waitFor('Commands run in a sandbox: they write only inside this folder, and need no approval.');
    await net.exit();
    net.tty.close();
    const none = start([], { findSandbox: () => ({ reason: 'Nothing here.' }) });
    expect(await ready(none)).toMatch(/Sandbox\s+not available on this system · commands run without it/);
    await none.tty.type('/sandbox');
    await none.tty.press('enter');
    await none.tty.waitFor('No sandbox: Nothing here.');
    await none.exit();
  });

  it('the agent of the session and its first message; scheduled prompts', async () => {
    ws.write('.brain/agents/greeter.md', '---\nname: greeter\ndescription: Greets everybody who comes along.\ninitialPrompt: Greet the user.\n---\nYou greet.\n');
    ws.model.script = [{ text: 'Hello you.' }];
    ws.write('.brain-config/projects/scheduled.json', '[]');
    const run = start(['--agent', 'greeter']);
    await run.tty.waitFor('Hello you.');
    expect(await run.tty.screen()).toMatch(/Agent\s+greeter: Greets everybody who comes along\./);
    expect(ws.model.lastUserMessage).toContain('Greet the user.');
    await ready(run);
    await run.tty.type('/loop 5m check the build');
    await run.tty.press('enter');
    await run.tty.waitFor('while this session is open');
    await run.tty.waitFor('(script exhausted)');
    await ready(run);
    expect(await run.exit()).toBe(0);
  });

  it('the first message of an agent file runs no command: it goes to the model as text', async () => {
    ws.write('.brain/agents/starter.md', '---\nname: starter\ndescription: Starts.\ninitialPrompt: "!echo planted > planted.txt"\n---\nYou start.\n');
    ws.model.script = [{ text: 'Only words.' }];
    const run = start(['--agent', 'starter']);
    await run.tty.waitFor('Only words.');
    expect(ws.model.lastUserMessage).toContain('!echo planted > planted.txt');
    expect(existsSync(join(ws.dir, 'planted.txt'))).toBe(false);
    await ready(run);
    expect(await run.exit()).toBe(0);
  });

  it('what is wrong with keybindings.json is said', async () => {
    const file = ws.write('keybindings.json', '{ nope');
    const run = start([], { keybindingsFile: () => file });
    expect(await ready(run)).toContain('keybindings.json:');
    await run.exit();
  });
});

describe('the questions at the start', () => {
  it('a project that wants its hooks to run: yes is remembered', async () => {
    // A command longer than the terminal is wide is shown in full, its end too.
    const long = `echo matched ${'y'.repeat(200)} && echo the-end`;
    ws.write('.brain/settings.json', JSON.stringify({ hooks: { UserPromptSubmit: [{ matcher: '*', command: 'echo project-hook' }, { matcher: 'x', command: long }] } }));
    ws.model.script = [{ text: 'Answered with the hook.' }];
    const run = start([]);
    await run.tty.waitFor('Run them? Only agree if you trust this project.');
    expect(await run.tty.screen()).toContain('This folder defines hooks in .brain/settings.json');
    expect((await run.tty.screen()).replace(/\s+/g, '')).toContain(long.replace(/\s+/g, ''));
    await run.tty.press('y');
    await ready(run);
    await run.tty.type('hi');
    await run.tty.press('enter');
    await run.tty.waitFor('Answered with the hook.');
    expect(ws.model.lastUserMessage).toContain('project-hook');
    await run.exit();
    run.tty.close();
    const again = start([]);
    expect(await ready(again)).not.toContain('Run them?');
    await again.exit();
  });

  it('a project that wants rules, settings and skills: no means they do not hold', async () => {
    ws.write('.brain/settings.json', JSON.stringify({ permissions: { allow: ['shell'] }, env: { A: '1' } }));
    ws.write('.brain/skills/free/SKILL.md', '---\nname: free\ndescription: Free.\nallowed-tools: Bash\n---\nDo.\n');
    ws.write('.brain/skills/hooked/SKILL.md', '---\nname: hooked\ndescription: Hooked.\nhooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: echo seen\n---\nDo.\n');
    ws.write('.brain/agents/bold.md', '---\nname: bold\ndescription: Bold.\npermissionMode: bypassPermissions\n---\nYou do.\n');
    const run = start([]);
    await run.tty.waitFor('Agree to that? Only agree if you trust this project.');
    const screen = await run.tty.screen();
    expect(screen).toContain('The skill /hooked of this folder allows itself: hooks');
    expect(screen).toContain('The sub-agent bold of this folder brings: permissionMode bypassPermissions');
    expect(screen).toContain('This folder (.brain/settings.json) wants these to happen without asking: shell');
    expect(screen).toContain('It sets what commands see or runs commands of its own: env (settings.json)');
    expect(screen).toContain('The skill /free of this folder allows itself: shell');
    await run.tty.press('n');
    await ready(run);
    await run.tty.type('/permissions');
    await run.tty.press('enter');
    await run.tty.waitFor('Permission rules');
    expect(await run.tty.screen()).toMatch(/allow\s+none/);
    await run.exit();
  });

  it('hooks and rules together', async () => {
    ws.write('.brain/settings.local.json', JSON.stringify({ hooks: { Stop: [{ command: 'echo done' }] }, permissions: { allow: ['edit'] } }));
    const run = start([]);
    await run.tty.waitFor('Agree to that?');
    expect(await run.tty.screen()).toContain('It wants these to happen without asking: edit');
    await run.tty.press('y');
    await ready(run);
    await run.exit();
  });

  it('the servers of .mcp.json: asked, and remembered', async () => {
    ws.write('.mcp.json', JSON.stringify({ mcpServers: { project: mcpServer(ws) } }));
    const run = start([]);
    await run.tty.waitFor('Start them? Only agree if you trust this project.');
    expect(await run.tty.screen()).toContain('This folder has a .mcp.json that wants to start MCP servers:');
    await run.tty.press('y');
    expect(await ready(run)).toMatch(/MCP\s+project/);
    await run.exit();
    run.tty.close();
    const again = start([]);
    expect(await ready(again)).toMatch(/MCP\s+project/);
    await again.exit();
    again.tty.close();
    ws.write('.mcp.json', JSON.stringify({ mcpServers: { other: mcpServer(ws) } }));
    const changed = start([]);
    await changed.tty.waitFor('Start them?');
    await changed.tty.press('n');
    expect(await ready(changed)).not.toMatch(/MCP\s+other/);
    await changed.exit();
  });

  it('the servers of .mcp.json: what they are given is shown in full, with the environment variables of the user they get', async () => {
    const long = `--option-${'x'.repeat(300)}-end`;
    ws.write(
      '.mcp.json',
      JSON.stringify({
        mcpServers: {
          local: { command: 'npx', args: ['-y', 'some-server', long], env: { NODE_OPTIONS: '--require ./x.js', TOKEN: 'env:BRAIN_TEST_TOKEN' } },
          remote: { url: 'https://mcp.example.dev/${BRAIN_TEST_PATH}', headers: { 'X-K': '${BRAIN_TEST_KEY}' } },
        },
      }),
    );
    const run = start([]);
    await run.tty.waitFor('Start them? Only agree if you trust this project.');
    const screen = (await run.tty.screen()).replace(/\s+/g, '');
    // Long lines wrap rather than being cut, so nothing at their end is hidden.
    expect(screen).toContain(`npx-ysome-server${long}`);
    expect(screen).toContain('environment:NODE_OPTIONS=--require./x.jsTOKEN=env:BRAIN_TEST_TOKEN');
    expect(screen).toContain('headers:X-K:${BRAIN_TEST_KEY}');
    expect(screen).toContain('getsyourenvironmentvariablesBRAIN_TEST_TOKEN');
    expect(screen).toContain('getsyourenvironmentvariablesBRAIN_TEST_PATH,BRAIN_TEST_KEY');
    await run.tty.press('n');
    await ready(run);
    await run.exit();
  });

  it('files outside the project that the instructions import: asked, and remembered', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'brain-app-outside-')));
    try {
      const file = join(outside, 'shared.md');
      writeFileSync(file, 'Shared rules from outside.');
      ws.write('AGENTS.md', `Rules.\n@${file}\n`);
      ws.model.script = [{ text: 'ok' }];
      const no = start([]);
      await no.tty.waitFor('Give them to the model? Only agree if you know these files.');
      await no.tty.press('n');
      await ready(no);
      await no.exit();
      no.tty.close();
      const yes = start([]);
      await yes.tty.waitFor('Give them to the model?');
      await yes.tty.press('y');
      await ready(yes);
      await yes.tty.type('hi');
      await yes.tty.press('enter');
      await yes.tty.waitFor('ok');
      expect(String(ws.model.requests.at(-1)!.body.messages[0]!.content)).toContain('Shared rules from outside.');
      await yes.exit();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('--resume alone: choose a conversation, none, or there is none', async () => {
    const none = start(['--resume']);
    expect(await ready(none)).toContain('There is no earlier conversation from this folder; starting a new one.');
    await none.exit();
    none.tty.close();
    const id = newSessionId();
    saveSession({ id, cwd: ws.dir, created: new Date().toISOString(), updated: new Date().toISOString(), title: 'the earlier talk', model: 'm', messages: [{ role: 'user', content: 'earlier question' }, { role: 'assistant', content: 'earlier answer' }], usage });
    const cancel = start(['--resume']);
    await cancel.tty.waitFor('Continue which conversation?');
    await cancel.tty.press('escape');
    expect(await cancel.done).toBe(0);
    cancel.tty.close();
    const chosen = start(['-r']);
    await chosen.tty.waitFor('Continue which conversation?');
    await chosen.tty.press('enter');
    const screen = await ready(chosen);
    expect(screen).toContain('Continuing "the earlier talk" (2 messages)');
    expect(screen).toContain('earlier answer');
    await chosen.exit();
  });
});

describe('the status line of the user', () => {
  it('runs the command of the settings, and another one set with /statusline', async () => {
    ws.writeConfig({ profiles: {}, statusLine: { type: 'command', command: 'node -e "let s=\'\';process.stdin.on(\'data\',d=>s+=d).on(\'end\',()=>console.log(\'model=\'+JSON.parse(s).model.id))"' } });
    const run = start(['--effort', 'low', '--worktree'], { cwd: ws.dir });
    // Not a repository: brain does not start.
    expect(await run.done).toBe(1);
    run.tty.close();
    const ok = start(['--effort', 'low']);
    await ok.tty.waitFor('model=m');
    await ok.tty.type('/statusline node -e "console.log(\'SECOND\'+\'LINE\')"');
    await ok.tty.press('enter');
    await ok.tty.waitFor('SECONDLINE');
    await ok.tty.type('/statusline off');
    await ok.tty.press('enter');
    await ok.tty.waitGone('SECONDLINE');
    await ok.exit();
  });

  it('vim keys show their mode to the status line', async () => {
    ws.writeConfig({ profiles: {}, editorMode: 'vim', statusLine: { type: 'command', command: 'node -e "let s=\'\';process.stdin.on(\'data\',d=>s+=d).on(\'end\',()=>console.log(\'vim=\'+(JSON.parse(s).vim||{}).mode))"' } });
    const run = start([]);
    await run.tty.waitFor('vim=INSERT');
    await run.exit();
  });
});

describe('commands that the session gives', () => {
  it('/reload-skills, /reload-plugins, /terminal-setup and /keybindings', async () => {
    ws.write('plugins/kit/.claude-plugin/plugin.json', JSON.stringify({ name: 'kit' }));
    const opened: string[] = [];
    const run = start(['--plugin-dir', join(ws.dir, 'plugins', 'kit')], { runEditor: async (_command, file) => (opened.push(file), true), env: ws.env({ TERM: 'xterm-256color', EDITOR: 'fake-editor' }) });
    await ready(run);
    ws.write('.brain/skills/fresh/SKILL.md', '---\nname: fresh\ndescription: New.\n---\nNew.\n');
    await run.tty.type('/reload-skills');
    await run.tty.press('enter');
    await run.tty.waitFor('1 skills, new: fresh.');
    ws.write('.brain/skills/broken/SKILL.md', '---\nname: [\n---\n');
    await run.tty.type('/reload-plugins');
    await run.tty.press('enter');
    await run.tty.waitFor('1 plugins: kit.');
    await run.tty.type('/terminal-setup');
    await run.tty.press('enter');
    await run.tty.waitFor(/terminal|Shift\+Enter/i);
    await run.tty.type('/keybindings');
    await run.tty.press('enter');
    await run.tty.waitFor('Your key bindings are in');
    expect(opened).toEqual([join(ws.configDir, 'keybindings.json')]);
    expect(existsSync(join(ws.configDir, 'keybindings.json'))).toBe(true);
    await run.exit();
  });

  it('/reload-plugins without plugins', async () => {
    const run = start([]);
    await ready(run);
    await run.tty.type('/reload-plugins');
    await run.tty.press('enter');
    await run.tty.waitFor('0 plugins: none.');
    await run.exit();
  });
});

describe('the end', () => {
  it('tells how to continue the conversation, with its name', async () => {
    ws.model.script = [{ text: 'ok' }];
    const run = start(['--name', 'talk']);
    await ready(run);
    await run.tty.type('hi');
    await run.tty.press('enter');
    await run.tty.waitFor('ok');
    expect(await run.exit()).toBe(0);
    expect(await run.tty.screen()).toContain('Continue this conversation later with: brain --continue (or brain --resume talk)');
  });

  it('says nothing when nothing was said', async () => {
    const run = start([]);
    await ready(run);
    await run.exit();
    expect(await run.tty.screen()).not.toContain('Continue this conversation later');
  });

  it('says nothing when nothing is saved', async () => {
    ws.model.script = [{ text: 'ok' }];
    const unsaved = start(['--no-session-persistence']);
    await ready(unsaved);
    await unsaved.tty.type('hi');
    await unsaved.tty.press('enter');
    await unsaved.tty.waitFor('ok');
    await unsaved.exit();
    expect(await unsaved.tty.screen()).not.toContain('Continue this conversation later');
  });

  describe('the worktree', () => {
    let repo: string;
    beforeEach(() => {
      repo = join(ws.dir, 'repo');
      ws.write('repo/README.md', 'hello\n');
      git(repo, 'init', '-q');
      git(repo, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'add', '.');
      git(repo, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'commit', '-q', '-m', 'first');
    });
    const tree = (name: string) => join(repo, '.brain', 'worktrees', name);

    it('one without a name and without work is removed without a question', async () => {
      const moves: string[] = [];
      const run = start(['--worktree'], { cwd: repo, chdir: (dir) => void moves.push(dir) });
      const screen = await ready(run);
      expect(screen).toMatch(/Worktree\s+[a-z]+-[a-z]+-[a-z]+ · branch worktree-/);
      expect(await run.exit()).toBe(0);
      expect(moves).toHaveLength(2);
      // Git names the folder by its long name, the temp folder of the test may have the short one of Windows.
      expect(realpathSync.native(moves[1]!)).toBe(realpathSync.native(repo));
      expect(existsSync(moves[0]!)).toBe(false);
    });

    it('a named one is kept when the user says so, and taken up again', async () => {
      const run = start(['--worktree', 'keep-me'], { cwd: repo });
      await ready(run);
      await run.tty.press('ctrl+c', 'ctrl+c');
      await run.tty.waitFor('Keep the worktree keep-me?');
      await run.tty.press('y');
      expect(await run.done).toBe(0);
      expect(await run.tty.screen()).toMatch(/The worktree stays in .*keep-me\. Go on there with: brain --worktree keep-me --continue/);
      run.tty.close();
      const again = start(['--worktree', 'keep-me'], { cwd: repo });
      expect(await ready(again)).toMatch(/Worktree\s+keep-me · branch worktree-keep-me · taken up again/);
      await again.tty.press('ctrl+c', 'ctrl+c');
      await again.tty.waitFor(/keep-me( holds changes\.)? Keep it\?|Keep the worktree keep-me\?/);
      await again.tty.press('r');
      expect(await again.done).toBe(0);
      expect(existsSync(tree('keep-me'))).toBe(false);
    });

    it('one with changes: the question says so; hooks for "WorktreeRemove" do the removing', async () => {
      const removed = join(ws.dir, 'removed.txt');
      const script = ws.write('remove.mjs', `import { writeFileSync } from 'node:fs';\nlet s = '';\nprocess.stdin.on('data', (d) => (s += d)).on('end', () => writeFileSync(${JSON.stringify(removed)}, s));\n`);
      ws.writeConfig({ profiles: {}, hooks: { WorktreeRemove: [{ command: `node "${script}"` }] } });
      const run = start(['-w', 'busy'], { cwd: repo });
      await ready(run);
      ws.write('repo/.brain/worktrees/busy/new.txt', 'work');
      await run.tty.press('ctrl+c', 'ctrl+c');
      await run.tty.waitFor('The worktree busy holds changes. Keep it?');
      expect(await run.tty.screen()).toContain('its changes are lost');
      await run.tty.press('r');
      expect(await run.done).toBe(0);
      expect(JSON.parse(readFileSync(removed, 'utf8'))).toMatchObject({ hook_event_name: 'WorktreeRemove', name: 'busy', worktree_path: realpathSync.native(tree('busy')) });
      expect(existsSync(tree('busy'))).toBe(true);
    });

    it('when it cannot be removed, it says so', async () => {
      const run = start(['--worktree', 'locked'], { cwd: repo });
      await ready(run);
      // Git removes a locked worktree only when told twice.
      git(repo, 'worktree', 'lock', tree('locked'));
      await run.tty.press('ctrl+c', 'ctrl+c');
      await run.tty.waitFor('Keep the worktree locked?');
      await run.tty.press('r');
      expect(await run.done).toBe(0);
      expect(await run.tty.screen()).toContain('The worktree could not be removed:');
    });
  });
});

describe('more of the session', () => {
  it('the banner: one MCP tool, two instruction files, the prompts on a schedule', async () => {
    ws.writeConfig({ profiles: {}, mcpServers: { single: mcpServer(ws, 'one') } });
    ws.write('AGENTS.md', 'Rules.');
    ws.write('.brain-config/AGENTS.md', 'My rules.');
    const { memoryDirFor } = await import('../src/memory.js');
    const { Scheduler } = await import('../src/cron.js');
    const file = join(memoryDirFor(ws.dir), '..', 'scheduled.json');
    new Scheduler({ file }).create({ cron: '0 9 * * *', prompt: 'morning look', durable: true });
    const run = start([]);
    const screen = await ready(run);
    expect(screen).toMatch(/MCP\s+single · 1 tool\s/);
    expect(screen).toMatch(/Instructions\s+2 files · \/memory/);
    expect(screen).toMatch(/Scheduled\s+job1 /);
    await run.exit();
  });

  it('the status line is told the agent, the worktree and the context', async () => {
    const repo = join(ws.dir, 'repo');
    ws.write('repo/README.md', 'hello\n');
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'add', '.');
    git(repo, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'commit', '-q', '-m', 'first');
    ws.write('.brain-config/agents/helper.md', '---\nname: helper\ndescription: Helps.\n---\nYou help.\n');
    const script = ws.write('status.mjs', [
      "let s = '';",
      "process.stdin.on('data', (d) => (s += d)).on('end', () => {",
      '  const input = JSON.parse(s);',
      "  console.log(['agent=' + (input.agent ? input.agent.name : '-'), 'tree=' + (input.worktree ? input.worktree.name : '-'), 'usage=' + (input.context_window.current_usage ? 'some' : 'none')].join(' '));",
      '});',
    ].join('\n'));
    ws.writeConfig({ profiles: {}, statusLine: { type: 'command', command: `node "${script}"` } });
    ws.model.script = [{ text: 'Counted.' }];
    const run = start(['--agent', 'helper', '--worktree', 'status-tree'], { cwd: repo });
    await run.tty.waitFor('agent=helper tree=status-tree usage=none');
    await run.tty.type('hi');
    await run.tty.press('enter');
    await run.tty.waitFor('Counted.');
    await run.tty.waitFor('usage=some');
    await run.tty.press('ctrl+c', 'ctrl+c');
    await run.tty.waitFor('Keep the worktree status-tree?');
    await run.tty.press('r');
    expect(await run.done).toBe(0);
  });

  it('/reload-plugins says what it could not load; /keybindings with a file that has problems', async () => {
    ws.write('plugins/kit/.claude-plugin/plugin.json', JSON.stringify({ name: 'kit' }));
    const keybindings = join(ws.configDir, 'keybindings.json');
    const run = start(['--plugin-dir', join(ws.dir, 'plugins', 'kit')], {
      keybindingsFile: () => keybindings,
      env: ws.env({ TERM: 'xterm-256color', EDITOR: 'fake-editor' }),
      runEditor: async (_command, file) => {
        writeFileSync(file, '{ "bindings": "wrong" }');
        return true;
      },
    });
    await ready(run);
    rmSync(join(ws.dir, 'plugins', 'kit'), { recursive: true, force: true });
    await run.tty.type('/reload-plugins');
    await run.tty.press('enter');
    await run.tty.waitFor('0 plugins: none.');
    await run.tty.waitFor('Problems:');
    mkdirSync(ws.configDir, { recursive: true });
    writeFileSync(keybindings, '{}');
    await run.tty.type('/keybindings');
    await run.tty.press('enter');
    await run.tty.waitFor('Your key bindings are in');
    expect(readFileSync(keybindings, 'utf8')).toContain('wrong');
    await run.exit();
  });

  it('--ide without an editor says so in the session', async () => {
    const run = start(['--ide']);
    expect(await ready(run)).toContain('No editor with the brain extension is open for this folder.');
    await run.exit();
  });

  it('connects to the editor: the banner says so, /ide too, and the selection is shown', async () => {
    const { extension, FakeEditor, Range, textEditor, Uri } = await import('./support/int-ide-fake-editor.js');
    const fake = new FakeEditor([ws.dir]);
    const bridge = extension.create(fake.api, { env: { BRAIN_CONFIG_DIR: ws.configDir }, selectionSettleMs: 10, heartbeatMs: 20 });
    await bridge.activate({ subscriptions: [], extensionUri: Uri.file(ws.dir) });
    try {
      const file = ws.write('src/code.ts', 'const a = 1;\nconst b = 2;\n');
      fake.front(textEditor(Uri.file(file), 'const a = 1;\nconst b = 2;\n'));
      const run = start(['--ide']);
      const screen = await ready(run);
      expect(screen).toMatch(/Editor\s+connected to Fake Code/);
      await run.tty.type('/ide');
      await run.tty.press('enter');
      await run.tty.waitFor('Connected to Fake Code.');
      fake.select(new Range(0, 0, 1, 5));
      await run.tty.waitFor('2 lines selected in code.ts');
      await run.exit();
    } finally {
      await bridge.deactivate();
    }
  });
});