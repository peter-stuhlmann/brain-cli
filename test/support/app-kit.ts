/**
 * Helpers for running brain in the test process: `main` with streams of its own (a pipe, or the
 * fake terminal of ui-tty.ts), a folder with a config folder of its own, and a session to run the
 * commands of the chat in.
 *
 *   const ws = await workspace();                    // a folder; BRAIN_CONFIG_DIR points into it
 *   const r = await runPiped(['-p', 'hi', ...ws.endpoint()], { cwd: ws.dir });
 *   expect(r.code).toBe(0);
 *   const run = startTty(['--yes', ...ws.endpoint()], { cwd: ws.dir });
 *   await run.tty.waitFor(GLYPH.prompt);
 *   ...
 *   await run.exit();                                // Ctrl+C twice, then the exit code
 *   await ws.close();
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { main, type MainIO } from '../../src/main.js';
import { FakeModel } from '../helpers.js';
import { Tty, type TtyOptions } from './ui-tty.js';

/** How long a wait for the screen lasts by default: long enough for a busy machine (the whole suite, with coverage). */
const PATIENCE_MS = 15_000;

/** The fake terminal of ui-tty.ts, waiting longer by default. */
export class PatientTty extends Tty {
  override waitFor(condition: Parameters<Tty['waitFor']>[0], ms = PATIENCE_MS, read?: Parameters<Tty['waitFor']>[2]): Promise<string> {
    return super.waitFor(condition, ms, read);
  }
}

/** A keyboard that is a pipe: what a test writes is what was piped in. */
export class PipeIn extends PassThrough {
  isTTY = false;
  setRawMode(): this {
    return this;
  }
}

/** An output stream that is a pipe or a file: it keeps what was written. */
export class Sink extends Writable {
  text = '';
  isTTY = false;
  columns = 0;
  rows = 0;

  constructor() {
    super({ decodeStrings: false });
  }

  override _write(chunk: string | Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.text += String(chunk);
    done();
  }
}

/** A folder to run brain in, with a config folder of its own and a fake model to talk to. */
export interface Workspace {
  dir: string;
  configDir: string;
  model: FakeModel;
  /** The options that point brain at the fake model. */
  endpoint(): string[];
  /** Writes the user's config.json. */
  writeConfig(config: object): void;
  /** Writes a file below the folder, making its folders. */
  write(path: string, text: string): string;
  /** The environment for brain: the test process's, with the config folder of this workspace. */
  env(extra?: Record<string, string>): NodeJS.ProcessEnv;
  close(): Promise<void>;
}

/**
 * Removes a folder. On Windows a folder stays locked while a program that a test stopped is still
 * ending in it (a command in the background, say), which on a busy machine takes a while.
 */
async function removeFolder(dir: string): Promise<void> {
  for (const end = Date.now() + 30_000; ; ) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (Date.now() > end) throw err;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
}

/** Makes a workspace; BRAIN_CONFIG_DIR of the test process points into it until `close`. */
export async function workspace(): Promise<Workspace> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'brain-app-')));
  const configDir = join(dir, '.brain-config');
  const saved = process.env.BRAIN_CONFIG_DIR;
  process.env.BRAIN_CONFIG_DIR = configDir;
  const model = new FakeModel();
  await model.start();
  const write = (path: string, text: string) => {
    const file = join(dir, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  return {
    dir,
    configDir,
    model,
    endpoint: () => ['--base-url', model.baseURL, '--model', 'm'],
    writeConfig: (config) => void write('.brain-config/config.json', JSON.stringify(config)),
    write,
    env: (extra = {}) => ({ ...process.env, BRAIN_CONFIG_DIR: configDir, BRAIN_PROFILE: '', BRAIN_MODEL: '', BRAIN_BASE_URL: '', BRAIN_API_KEY: '', BRAIN_PROVIDER: '', BRAIN_IDE_PORT: '', ...extra }),
    close: async () => {
      process.env.BRAIN_CONFIG_DIR = saved;
      await model.stop();
      await removeFolder(dir);
    },
  };
}

/**
 * A small MCP server over stdio: the tools "add" and "approve" (which answers questions for
 * approval: write_file is allowed; a command with "nojson" or "broken" gets an answer that is no JSON
 * or broken JSON; the rest is refused, with a message),
 * 22 resources and a pattern, the prompt "review", and instructions.
 */
export const MCP_SERVER = `
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const tools = [
  { name: 'add', description: 'Adds two numbers\\nSecond line', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } },
  { name: 'approve', description: 'Answers questions for approval', inputSchema: { type: 'object' } },
];
const listed = process.argv[2] === 'one' ? tools.slice(0, 1) : tools;
const resources = Array.from({ length: 22 }, (_, i) => ({ uri: 'note://' + i, name: 'note ' + i, ...(i === 0 ? { description: 'The first note' } : {}) }));
const prompts = [{ name: 'review', description: 'Reviews a change', arguments: [{ name: 'number', required: true }] }, { name: 'plain' }];
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  const method = message.method;
  if (method === 'initialize') reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'test', version: '1.0.0' }, instructions: 'Use add for sums.' });
  else if (method === 'tools/list') reply({ tools: listed });
  else if (method === 'resources/list') reply({ resources });
  else if (method === 'resources/templates/list') reply({ resourceTemplates: [{ uriTemplate: 'note://{id}', name: 'a note' }] });
  else if (method === 'resources/read') reply({ contents: [{ uri: message.params.uri, text: 'The note says hello.' }] });
  else if (method === 'prompts/list') reply({ prompts });
  else if (method === 'prompts/get') reply({ messages: [
    { role: 'user', content: { type: 'text', text: 'Review change ' + (message.params.arguments?.number ?? '?') + '.' } },
    { role: 'user', content: { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' } },
  ] });
  else if (method === 'tools/call') {
    const args = message.params.arguments ?? {};
    if (message.params.name === 'add') reply({ content: [{ type: 'text', text: String(args.a + args.b) }] });
    else {
      const command = String(args.input?.command ?? '');
      const text = args.tool_name === 'write_file' ? JSON.stringify({ behavior: 'allow' }) : command.includes('nojson') ? 'no json here' : command.includes('broken') ? 'answer: { broken }' : JSON.stringify({ behavior: 'deny', message: 'not this one' });
      reply({ content: [{ type: 'text', text }] });
    }
  } else if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`;

/** Writes the MCP server into the workspace; returns how to start it, as a server of the config. With "one" it has the tool "add" alone. */
export function mcpServer(ws: Workspace, ...options: Array<'one'>): { command: string; args: string[] } {
  return { command: process.execPath, args: [ws.write('mcp-server.mjs', MCP_SERVER), ...options] };
}

/** What a run of brain left behind. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Options for a run: the parts of `MainIO` a test sets, what is piped in, and where the output goes for a test that watches it while brain runs. */
export type RunOptions = Omit<MainIO, 'stdin' | 'stdout' | 'stderr'> & { stdin?: string; keepStdinOpen?: boolean; stdout?: Sink };

/** Runs brain with its input and output as pipes, as in `echo … | brain -p … > file`. */
export async function runPiped(argv: string[], options: RunOptions = {}): Promise<RunResult & { stdin: PipeIn }> {
  const { stdin: text, keepStdinOpen, stdout = new Sink(), ...io } = options;
  const stdin = new PipeIn();
  const stderr = new Sink();
  if (!keepStdinOpen) stdin.end(text ?? '');
  else if (text) stdin.write(text);
  const code = await main(argv, { chdir: () => undefined, ...io, stdin, stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text, stdin };
}

/** brain running on the fake terminal. */
export interface TtyRun {
  tty: Tty;
  /** Resolves with the exit code once brain is done. */
  done: Promise<number>;
  /** Leaves the chat with Ctrl+C twice and resolves with the exit code. */
  exit(): Promise<number>;
}

/** Starts brain on the fake terminal of ui-tty.ts, as a user would in a terminal. */
export function startTty(argv: string[], options: Omit<RunOptions, 'stdin'> & { tty?: TtyOptions } = {}): TtyRun {
  const { tty: ttyOptions, ...io } = options;
  const tty = new PatientTty({ cols: 100, rows: 40, ...ttyOptions });
  const done = main(argv, {
    chdir: () => undefined,
    env: { TERM: 'xterm-256color', ...ttyOptions?.env },
    platform: 'linux',
    events: tty.events,
    suspend: () => undefined,
    keybindingsFile: () => join(tmpdir(), `brain-app-none-${process.pid}`, 'keybindings.json'),
    ...io,
    stdin: tty.stdin,
    stdout: tty.stdout,
    stderr: tty.stderr,
  });
  return {
    tty,
    done,
    exit: async () => {
      await tty.press('ctrl+c', 'ctrl+c');
      return done;
    },
  };
}
