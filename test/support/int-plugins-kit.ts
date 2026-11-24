import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach } from 'vitest';
import { ConfigError } from '../../src/config.js';
import { runPluginCommand } from '../../src/plugin-command.js';
import { addMarketplace, PLUGIN_LIMITS } from '../../src/plugins.js';
import type { Terminal } from '../../src/ui.js';
import { removeDir } from '../helpers.js';

/**
 * What the plugin tests are made of: a folder of their own for each test (with the config
 * folder of brain in it), files, archives, a web server on this computer, a terminal.
 */

/** The folder of the test that runs. Updated before each test. */
export let workDir = '';
/** A project folder, for what is installed for a project. */
export let project = '';
export const configDir = () => join(workDir, '.brain-config');
export const pluginsHome = () => join(configDir(), 'plugins');
export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
/** What fetching left behind in the plugins folder. Nothing, when all is well. */
export const leftovers = () => (existsSync(pluginsHome()) ? readdirSync(pluginsHome()).filter((name) => name.startsWith('.fetch-')) : []);

/** Writes a file, making the folders it needs. */
export function put(file: string, content: string | Buffer): string {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
  return file;
}

export type Files = Record<string, string | Buffer>;

export function writeFiles(root: string, files: Files): string {
  for (const [path, content] of Object.entries(files)) put(join(root, ...path.split('/')), content);
  return root;
}

/** The files of a small plugin: a manifest and one command. */
export const kitFiles = (name = 'kit', version = '1.0.0', more: object = {}): Files => ({
  '.claude-plugin/plugin.json': JSON.stringify({ name, version, description: `The ${name}`, ...more }),
  'commands/hello.md': 'Say hello.',
});

/** Builds a ZIP archive. `deflate` packs the files; otherwise they are stored as they are. */
export function zip(files: Files, deflate = false): Buffer {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = Buffer.from(path);
    const data = Buffer.from(content);
    const packed = deflate ? deflateRawSync(data) : data;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(deflate ? 8 : 0, 8);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const listed = Buffer.alloc(46);
    listed.writeUInt32LE(0x02014b50, 0);
    listed.writeUInt16LE(20, 4);
    listed.writeUInt16LE(20, 6);
    listed.writeUInt16LE(0x800, 8);
    listed.writeUInt16LE(deflate ? 8 : 0, 10);
    listed.writeUInt32LE(crc32(data), 16);
    listed.writeUInt32LE(packed.length, 20);
    listed.writeUInt32LE(data.length, 24);
    listed.writeUInt16LE(name.length, 28);
    listed.writeUInt32LE(offset, 42);
    parts.push(header, name, packed);
    list.push(listed, name);
    offset += header.length + name.length + packed.length;
  }
  const listBytes = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(list.length / 2, 8);
  end.writeUInt16LE(list.length / 2, 10);
  end.writeUInt32LE(listBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, listBytes, end]);
}

/** Builds a gzipped tar archive. Every path gets `prefix` in front, the way npm puts "package/" there. */
export function tarball(files: Files, prefix = ''): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(prefix + path, 0, 100);
    header.write('0000644', 100);
    header.write('0000000', 108);
    header.write('0000000', 116);
    header.write(data.length.toString(8).padStart(11, '0'), 124);
    header.write('00000000000', 136);
    header.fill(' ', 148, 156);
    header.write('0', 156);
    header.write('ustar', 257);
    header.write('00', 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, '0'), 148);
    header[154] = 0;
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

export interface Served {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
  /** Send no length, so that the size only shows while the body arrives. */
  unsized?: boolean;
  /** Never answer. */
  hang?: boolean;
  /** Send the head and the start of the body, and then nothing more. */
  stall?: boolean;
}

/** A web server on this computer that serves what the tests put on it, and remembers what was asked for. */
export class Web {
  base = '';
  readonly hits: string[] = [];
  private readonly routes = new Map<string, Served>();
  private server?: Server;

  async start(): Promise<void> {
    this.routes.clear();
    this.hits.length = 0;
    this.server = createServer((req, res) => this.answer(req, res));
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', done));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private answer(req: IncomingMessage, res: ServerResponse): void {
    this.hits.push(req.url ?? '');
    const route = this.routes.get(req.url ?? '');
    if (!route) return void res.writeHead(404).end('not found');
    if (route.hang) return;
    const body = Buffer.from(route.body ?? '');
    res.writeHead(route.status ?? 200, { ...(route.unsized ? {} : { 'content-length': String(body.length) }), ...route.headers });
    if (route.stall) return void res.write(body.subarray(0, 1));
    res.end(body);
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((done) => this.server?.close(done));
  }

  /** Serves `body` at `path` and returns the address. */
  serve(path: string, body: Buffer | string, more: Served = {}): string {
    this.routes.set(path, { body, ...more });
    return this.base + path;
  }

  /** `path` sends whoever asks on to `to`. */
  redirect(path: string, to: string): string {
    this.routes.set(path, { status: 302, headers: { location: to } });
    return this.base + path;
  }

  count(path: string): number {
    return this.hits.filter((hit) => hit === path).length;
  }
}

export const web = new Web();
const ESCAPES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** What a test terminal is asked; it answers with the text, or with what the function returns. */
export type Answer = string | null | (() => string | null);

/** A terminal that records what is logged. With answers it counts as one somebody sits at, and gives them one by one. */
export function terminal(answers: Answer[] = []) {
  const logs: string[] = [];
  const asked: string[] = [];
  let cancelled = 0;
  const term = {
    interactive: answers.length > 0,
    onInterrupt: undefined as (() => void) | undefined,
    open() {},
    close() {},
    cancelQuestion: () => {
      cancelled++;
      return false;
    },
    startSpinner() {},
    stopSpinner() {},
    log: (text = '') => logs.push(text),
    error: (text: string) => logs.push(text),
    question: async (prompt: string) => {
      asked.push(prompt);
      const answer = answers.shift();
      return typeof answer === 'function' ? answer() : (answer ?? null);
    },
  };
  // The test terminal has what `brain plugin` uses of a terminal, and nothing else.
  return { term: term as unknown as Terminal, raw: term, asked, cancelled: () => cancelled, text: () => logs.join('\n').replace(ESCAPES, '') };
}

/** Runs `brain plugin …` the way cli.ts does, in the project folder. A refusal comes back as exit code 1 with its message. */
export async function run(args: string[], cwd = project, answers: Answer[] = []): Promise<{ code: number; text: string; asked: string[] }> {
  const { term, text, asked } = terminal(answers);
  try {
    const code = await runPluginCommand(args, term, {}, cwd);
    return { code, text: text(), asked };
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return { code: 1, text: `${text()}\n${err.message}`, asked };
  }
}

/** Makes a marketplace folder that lists `plugins` and adds it. Entries need not be valid: tests list broken ones on purpose. */
export async function market(name: string, plugins: unknown[], files: Files = {}, root = join(workDir, name)): Promise<string> {
  writeFiles(root, { '.claude-plugin/marketplace.json': JSON.stringify({ name, owner: { name: 'Team' }, plugins }), ...files });
  await addMarketplace(root);
  return root;
}

/** The files of `plugin` as files of a marketplace, below "plugins/<folder>". */
export const inMarket = (folder: string, files: Files): Files => Object.fromEntries(Object.entries(files).map(([path, content]) => [`plugins/${folder}/${path}`, content]));

export const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Runs Git in `dir` and returns what it printed. */
export function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** Makes `dir` a Git repository with one commit of everything in it. */
export function gitRepository(dir: string): string {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

/**
 * Gives every test a folder of its own, with the config folder of brain in it, and the web
 * server; puts the limits of downloads back afterwards. Call it once at the top of a test file.
 */
export function useSandbox(): void {
  let savedConfigDir: string | undefined;
  const limits = { ...PLUGIN_LIMITS };
  beforeEach(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'brain-plugins2-'));
    project = join(workDir, 'project');
    mkdirSync(project);
    savedConfigDir = process.env.BRAIN_CONFIG_DIR;
    process.env.BRAIN_CONFIG_DIR = configDir();
    await web.start();
  });
  afterEach(async () => {
    Object.assign(PLUGIN_LIMITS, limits);
    process.env.BRAIN_CONFIG_DIR = savedConfigDir;
    await web.stop();
    await removeDir(workDir);
  });
}
