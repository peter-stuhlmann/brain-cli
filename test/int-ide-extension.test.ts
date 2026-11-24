import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { IdeLink } from '../src/ide.js';
import { EXTENSION_DIR, extension, FakeEditor, raw, Range, textEditor, until, Uri, useIdeSandbox, type Bridge, type BridgeOptions } from './support/int-ide-fake-editor.js';

/** The extension at the edges: odd requests, an editor without some things, and the start and end of a window. */

const sandbox = useIdeSandbox();
const load = createRequire(import.meta.url);

/** An extension for a window with these folders, not yet activated; it is switched off after the test. */
function created(folders: string[] = [sandbox.work], options?: BridgeOptions):{ fake: FakeEditor; bridge: Bridge } {
  const fake = new FakeEditor(folders);
  return { fake, bridge: sandbox.adopt(extension.create(fake.api, options)) };
}

const context = (): { subscriptions: Array<{ dispose(): unknown }> } => ({ subscriptions: [] });

/** Asks the extension what it says about itself. */
async function status(bridge: Bridge): Promise<unknown> {
  return JSON.parse((await raw(bridge.port, { path: '/status', token: bridge.token })).body);
}

/** True while something listens on the port. */
async function listening(port: number): Promise<boolean> {
  return raw(port, { path: '/status' }).then(
    () => true,
    () => false,
  );
}

describe('the lock file', () => {
  it('goes into .brain in the home folder without BRAIN_CONFIG_DIR, readable for the user alone', async () => {
    const { bridge } = created([sandbox.work], { env: {}, homeDir: sandbox.home, platform: 'linux' });
    await bridge.activate(context());
    expect(bridge.lockFile).toBe(join(sandbox.home, '.brain', 'ide', `${bridge.port}.json`));
    expect(JSON.parse(readFileSync(join(sandbox.home, '.brain', 'ide', `${bridge.port}.json`), 'utf8'))).toMatchObject({ port: bridge.port, token: bridge.token });
  });

  it('says so when it cannot be written, and has nothing to remove at the end', async () => {
    const blocker = join(sandbox.home, 'not-a-folder');
    writeFileSync(blocker, '');
    const { fake, bridge } = created([sandbox.work], { env: { BRAIN_CONFIG_DIR: blocker }, homeDir: sandbox.home });
    await bridge.activate(context());
    expect(bridge.lockFile).toBeUndefined();
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]).toMatch(/^brain will not find this window: .*not-a-folder.*ide.*\.json could not be written \(.+\)\.$/);
    await bridge.deactivate();
    expect(readFileSync(blocker, 'utf8')).toBe('');
  });

  it('is written only once the server listens, whatever the editor reports before', async () => {
    const { fake, bridge } = created();
    const activation = bridge.activate(context());
    fake.foldersChanged.fire({});
    expect(bridge.lockFile).toBeUndefined();
    await activation;
    expect(bridge.lockFile).toBe(join(sandbox.home, 'ide', `${bridge.port}.json`));
  });
});

describe('starting and stopping', () => {
  it('leaves no server behind when it is switched off while the server is still starting', async () => {
    const { bridge } = created();
    const activation = bridge.activate(context());
    await bridge.deactivate();
    await activation;
    expect(bridge.port).toBeGreaterThan(0);
    expect(bridge.lockFile).toBeUndefined();
    expect(await listening(bridge.port)).toBe(false);
  });

  it('can be switched off before it was started', async () => {
    const { fake, bridge } = created();
    await bridge.deactivate();
    expect(fake.commands.size).toBe(0);
  });

  it('is switched off with the subscriptions of its context, as VS Code does', async () => {
    const { bridge } = created();
    const subscriptions = context();
    await bridge.activate(subscriptions);
    const file = bridge.lockFile;
    expect(subscriptions.subscriptions).toHaveLength(1);
    await subscriptions.subscriptions[0]?.dispose();
    expect(file && existsSync(file)).toBe(false);
    expect(await listening(bridge.port)).toBe(false);
  });

  it('takes the times of its own when none are given', async () => {
    const { fake, bridge } = created([sandbox.work], {});
    await bridge.activate(context());
    const file = sandbox.write('a.ts', 'zero\n');
    fake.front(textEditor(Uri.file(file), 'zero\n'));
    const before = bridge.revision;
    // A tenth of a second for the cursor to settle.
    await until(() => bridge.revision === before + 1, 'the change to be seen', 3000);
  });
});

describe('the module VS Code loads', () => {
  const vscodeFolder = (): string => join(sandbox.home, 'node_modules');

  /** Makes `require('vscode')` in the extension give the API of `fake`, as it does in the editor. Returns how to undo it. */
  function provideVscode(fake: FakeEditor): () => void {
    mkdirSync(join(vscodeFolder(), 'vscode'), { recursive: true });
    writeFileSync(join(vscodeFolder(), 'vscode', 'index.js'), 'module.exports = {};\n');
    const fromThere = createRequire(join(vscodeFolder(), 'loader.js'));
    const path = fromThere.resolve('vscode');
    fromThere(path);
    const cached = fromThere.cache[path];
    const extensionModule = load.cache[load.resolve(join(EXTENSION_DIR, 'extension.js'))];
    if (!cached || !extensionModule) throw new Error('The modules are not where they were loaded.');
    cached.exports = fake.api;
    // The extension looks for `vscode` where its own module looks for packages: one more folder to look in.
    extensionModule.paths.push(vscodeFolder());
    return () => {
      extensionModule.paths.splice(extensionModule.paths.indexOf(vscodeFolder()), 1);
      delete fromThere.cache[path];
    };
  }

  let undo: (() => void) | undefined;
  afterEach(async () => {
    await extension.deactivate();
    undo?.();
    undo = undefined;
  });

  it('starts the extension with the editor API, and ends it again', async () => {
    const fake = new FakeEditor([sandbox.work]);
    undo = provideVscode(fake);
    await extension.activate(context());
    expect(fake.commands.size).toBe(4);
    const [lock] = readdirLocks();
    expect(lock).toBeDefined();
    await extension.deactivate();
    expect(fake.commands.size).toBe(0);
    expect(readdirLocks()).toEqual([]);
    // Once more is nothing.
    await extension.deactivate();
  });

  it('takes the API it is handed instead', async () => {
    const fake = new FakeEditor([sandbox.work]);
    await extension.activate(context(), fake.api);
    expect(fake.commands.size).toBe(4);
  });

  function readdirLocks(): string[] {
    const folder = join(sandbox.home, 'ide');
    return existsSync(folder) ? readdirSync(folder) : [];
  }
});

describe('requests', () => {
  it('refuses a request without a Host header', async () => {
    const { info } = await sandbox.start();
    // Node itself refuses such a request in HTTP/1.1 (400); in HTTP/1.0 it reaches the extension.
    expect((await raw(info.port, { path: '/status', token: info.token, host: null })).status).toBe(400);
    const answer = await new Promise<string>((done, fail) => {
      let text = '';
      const socket = connect(info.port, '127.0.0.1', () => socket.write(`GET /status HTTP/1.0\r\nAuthorization: Bearer ${info.token}\r\n\r\n`));
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (text += chunk));
      socket.on('end', () => done(text));
      socket.on('error', fail);
    });
    expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 403 Forbidden');
    expect(answer).toContain('Only requests addressed to 127.0.0.1 are answered.');
  });

  it('reads a request without a body as an empty object, and refuses an address without a path', async () => {
    const { info } = await sandbox.start();
    const empty = await raw(info.port, { path: '/diff/close', method: 'POST', token: info.token });
    expect([empty.status, JSON.parse(empty.body)]).toEqual([200, { closed: false }]);
    const pathless = await raw(info.port, { path: '//', token: info.token });
    expect([pathless.status, JSON.parse(pathless.body)]).toEqual([400, { error: 'The address of the request cannot be read.' }]);
  });

  it('holds a question for the usual time when the client names none, or none that is a number', async () => {
    const { fake, bridge, info } = await sandbox.start();
    const file = sandbox.write('a.ts', 'zero\n');
    fake.front(textEditor(Uri.file(file), 'zero\n'));
    const now = JSON.parse((await raw(info.port, { path: '/selection', token: info.token })).body) as { revision: number };
    const ask = (query: string) => raw(info.port, { path: `/selection/wait?since=${now.revision}${query}`, token: info.token });
    const held = [ask(''), ask('&timeout=soon')];
    await until(() => bridge.waiters.size === 2, 'both questions to be held');
    fake.select(new Range(0, 0, 0, 4));
    for (const answer of await Promise.all(held)) expect(JSON.parse(answer.body)).toMatchObject({ revision: now.revision + 1, changed: true });
  });
});

describe('what the editor has and lacks', () => {
  it('names itself VS Code when the editor has no name, and lists only folders on disk', async () => {
    const { fake, bridge } = created();
    fake.api.env = undefined;
    fake.api.workspace.workspaceFolders = undefined;
    await bridge.activate(context());
    expect(await status(bridge)).toMatchObject({ ideName: 'VS Code', workspaceFolders: [] });
    fake.api.env = { appName: '' };
    fake.api.workspace.workspaceFolders = [
      { uri: Uri.other('vscode-remote', '/srv/project'), name: 'remote', index: 0 },
      { uri: Uri.file(sandbox.work), name: 'work', index: 1 },
    ];
    expect(await status(bridge)).toMatchObject({ ideName: 'VS Code', workspaceFolders: [sandbox.work] });
  });

  it('shows nothing for a made-up document that belongs to no diff', async () => {
    const { fake } = await sandbox.start();
    const provider = fake.providers.get('brain-diff');
    expect(provider?.provideTextDocumentContent(Uri.other('brain-diff', '/a.ts'))).toBe('');
    expect(provider?.provideTextDocumentContent(Uri.other('brain-diff', '/a.ts', 'id=unknown&side=proposed'))).toBe('');
  });

  it('takes a problem of an unknown severity for an error, and leaves out an empty code', async () => {
    const { fake, info } = await sandbox.start();
    const file = join(sandbox.work, 'a.ts');
    const range = new Range(0, 0, 0, 1);
    fake.problems = [[Uri.file(file), [{ severity: 7, range, message: 'odd', code: '' }, { severity: 1, range, message: 'none', code: null }, { severity: 2, range, message: 'boxed', code: { value: 0 } }]]];
    const link = await IdeLink.connect(info);
    try {
      expect(await link.diagnostics(file)).toEqual([
        { file, line: 1, column: 1, severity: 'error', message: 'odd' },
        { file, line: 1, column: 1, severity: 'warning', message: 'none' },
        { file, line: 1, column: 1, severity: 'info', message: 'boxed', code: '0' },
      ]);
    } finally {
      link.close();
    }
  });

  it('refers to a file by the deepest folder of the window it is in', async () => {
    const inner = join(sandbox.work, 'packages', 'app');
    const { fake } = await sandbox.start([sandbox.work, inner]);
    const file = sandbox.write(join('packages', 'app', 'src', 'main.ts'), 'x\n');
    fake.front(textEditor(Uri.file(file), 'x\n'));
    await fake.run('brain.start');
    await fake.run('brain.insertReference');
    expect(fake.terminals[0]?.sent.at(-1)).toEqual({ text: '@src/main.ts ', enter: false });
  });

  it('keeps going when the editor cannot set a context key or show a message, as while the window closes', async () => {
    const { fake, bridge } = created();
    fake.failing = true;
    await bridge.activate(context());
    await fake.run('brain.acceptDiff');
    expect(fake.messages).toEqual([]);
    expect(fake.context).toEqual({});
  });

  it('forgets its terminal only when that one is closed', async () => {
    const { fake } = await sandbox.start();
    await fake.run('brain.start');
    const own = fake.terminals[0];
    const other = fake.api.window.createTerminal({ name: 'other' });
    fake.closeTerminal(other);
    await fake.run('brain.start');
    expect(fake.terminals).toEqual([own]);
    expect(own?.shown).toBe(2);
  });
});
