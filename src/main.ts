import { readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { isParseError, parseCommandLine, USAGE, type Options } from './cli-options.js';
import { ConfigError } from './config.js';
import { enableDebug } from './debug.js';
import { runHooks } from './hooks.js';
import { runInteractive } from './interactive.js';
import { resolveMainIO, type AppIO, type MainIO } from './main-io.js';
import { headlessOutput, readFormats, runOneShot } from './oneshot.js';
import { PolicyError } from './policy.js';
import { SettingsError } from './settings.js';
import { startSession, type SessionSetup } from './startup.js';
import { isSubcommand, runSubcommand } from './subcommands.js';
import { pc, Terminal } from './ui.js';
import { openInputStream } from './remote.js';

/**
 * The program: `brain [options] [prompt]` and its subcommands. `main` returns the exit code and
 * never ends the process itself, so it runs in a test as it runs as the program (src/cli.ts).
 */

export type { MainIO } from './main-io.js';

/** The version of brain, from its package.json. */
export function version(): string {
  // brain's own package.json, which always names its version.
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

/** Reads everything piped in, as text. */
async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const decoder = new StringDecoder('utf8');
  let text = '';
  for await (const chunk of stream) text += decoder.write(chunk);
  return (text + decoder.end()).trim();
}


/**
 * The hooks for "Setup" (--init, --init-only, --maintenance): once when a project is set up, or for
 * maintenance. They cannot block. Returns the exit code when the program ends here (--init-only).
 */
async function runSetup(session: SessionSetup, values: Options): Promise<number | undefined> {
  const { agent, hooks, cwd, term, app } = session;
  const outcome = await runHooks(hooks, 'Setup', { trigger: values.maintenance ? 'maintenance' : 'init' }, { cwd, sessionId: agent.sessionId });
  for (const warning of outcome.warnings) term.log(pc.yellow(warning));
  if (outcome.output) agent.note(`Output of the user's hook for setting up the project:\n${outcome.output}`);
  if (!values['init-only']) return undefined;
  if (outcome.output) app.stdout.write(`${outcome.output}\n`);
  await session.finish('other');
  return 0;
}

/** Runs brain with the words of its command line; returns the exit code. */
async function run(argv: string[], app: AppIO, term: Terminal): Promise<number> {
  // What an administrator set for this computer wins over everything else.
  const policy = app.loadPolicy();
  const [first, ...rest] = argv;
  if (isSubcommand(first)) return runSubcommand(first, rest, app, term, policy, version());

  const line = parseCommandLine(argv);
  const { values } = line;
  if (values.help) {
    app.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (values.version) {
    app.stdout.write(`${version()}\n`);
    return 0;
  }
  if (values.debug !== undefined || values['debug-file']) enableDebug(values.debug || undefined, values['debug-file']);
  const formats = readFormats(values);
  const stdinPiped = !app.stdin.isTTY;
  const oneShot = values.print !== undefined || stdinPiped || values['init-only'] === true;
  const headless = oneShot ? headlessOutput(formats, values, app.stdout) : undefined;
  // In json and stream-json the answer must not mix into what stdout carries.
  if (headless) term.out = () => undefined;
  // Piped input is read first: afterwards the keyboard (if there is one) belongs to the prompts. A stream of messages is read as it comes.
  const piped = stdinPiped && formats.input === 'text' ? await readAll(app.stdin) : '';
  // With --remote-questions the questions go to the program at the other end, from the setup of the session on.
  const input = oneShot && formats.input === 'stream-json' ? openInputStream(app, term, Boolean(values['remote-questions'])) : undefined;

  const session = await startSession({ line, app, term, policy, oneShot, headless });
  if (!session) return 0;
  if (values.init || values['init-only'] || values.maintenance) {
    const code = await runSetup(session, values);
    if (code !== undefined) return code;
  }
  if (oneShot) return runOneShot(session, { formats, headless, prompt: line.prompt, piped, version: version(), input });
  return runInteractive(session, line.prompt, version());
}

/** Errors whose message says what to do: they are told as they are. */
const isKnown = (err: unknown): err is Error => err instanceof ConfigError || err instanceof SettingsError || err instanceof PolicyError || isParseError(err);

/** Tells the user what went wrong: a known error by its message; anything else with where it happened. */
function reportError(err: unknown, stderr: NodeJS.WritableStream): void {
  const text = isKnown(err) ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err);
  stderr.write(`${pc.red(text)}\n`);
  if (isParseError(err)) stderr.write('Run `brain --help` for usage.\n');
}

/**
 * Runs brain. `io` gives the terminal, the folder, the environment and the process to work on;
 * without it the real ones are used. Resolves with the exit code; errors are told on stderr.
 */
export async function main(argv: string[], io: MainIO = {}): Promise<number> {
  const app = resolveMainIO(io);
  const term = new Terminal(app);
  try {
    const code = await run(argv, app, term);
    term.close();
    return code;
  } catch (err) {
    // The spinner and an unfinished line go first, so the message stands on a line of its own.
    term.close();
    reportError(err, app.stderr);
    return 1;
  }
}

