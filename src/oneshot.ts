import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TurnResult } from './agent.js';
import type { Options } from './cli-options.js';
import { ConfigError } from './config.js';
import { HeadlessOutput, historyOf, OUTPUT_FORMATS, type OutputFormat } from './headless.js';
import type { PastedImage } from './mentions.js';
import { answerControl, controlResponse, type InputStream } from './remote.js';
import { sessionControl } from './remote-session.js';
import { permissionModeInForce } from './startup-settings.js';
import type { SessionSetup } from './startup.js';
import { expandSlash } from './slash.js';
import { pc } from './ui.js';
import type { Usage } from './usage.js';
import { isRecord } from './values.js';
import { messageOf } from './error-text.js';

/**
 * A one-shot run (`brain -p`, or input piped in): the answer goes to stdout as text, as one JSON
 * object, or as a stream of JSON lines; the input may be a stream of messages too.
 */


/** The formats of a run, as the options give them. */
export interface Formats {
  output: OutputFormat;
  input: 'text' | 'stream-json';
}

const isOutputFormat = (value: string): value is OutputFormat => (OUTPUT_FORMATS as readonly string[]).includes(value);

/** Reads and checks --output-format and --input-format, and what they need. */
export function readFormats(values: Options): Formats {
  const output = values['output-format'] ?? 'text';
  if (!isOutputFormat(output)) throw new ConfigError(`Unknown output format "${output}". Use one of: ${OUTPUT_FORMATS.join(', ')}.`);
  const input = values['input-format'] ?? 'text';
  if (input !== 'text' && input !== 'stream-json') throw new ConfigError('--input-format is text or stream-json.');
  if (input === 'stream-json' && output !== 'stream-json') throw new ConfigError('--input-format stream-json needs --output-format stream-json.');
  if (output === 'stream-json' && !values.verbose) throw new ConfigError('--output-format stream-json needs --verbose, as with Claude Code.');
  if (values['remote-questions'] && input !== 'stream-json') throw new ConfigError('--remote-questions needs --input-format stream-json: the answers come on that stream.');
  return { output, input };
}

/** The output for json and stream-json; undefined for text, where the answer is printed as it comes. */
export function headlessOutput(formats: Formats, values: Options, stdout: NodeJS.WritableStream): HeadlessOutput | undefined {
  if (formats.output === 'text') return undefined;
  return new HeadlessOutput(formats.output, { partial: values['include-partial-messages'], write: (line) => void stdout.write(line) });
}

/** What was used since an earlier count. */
function lessUsage(now: Usage, before: Usage): Usage {
  return { requests: now.requests - before.requests, input: now.input - before.input, cached: now.cached - before.cached, cacheWrite: now.cacheWrite - before.cacheWrite, output: now.output - before.output };
}

/** What a one-shot run is given besides the session. */
export interface OneShotInput {
  formats: Formats;
  headless?: HeadlessOutput;
  /** The words after the options, and what was piped in. */
  prompt: string;
  piped: string;
  version: string;
  /** The stream of messages (`--input-format stream-json`), read since the start; without it the prompt is one message. */
  input?: InputStream;
}

/** The JSON schema of --json-schema: the text itself, or a file (relative to `cwd`) that holds it. */
function readSchema(value: string, cwd: string): Record<string, unknown> {
  const file = resolve(cwd, value);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : value;
  const schema: unknown = JSON.parse(text);
  if (!isRecord(schema)) throw new ConfigError('--json-schema must be a JSON object.');
  return schema;
}

/** Resolves when a sub-agent in the background has ended, at until (epoch ms), or when the run is stopped, whichever comes first. */
async function settledOrLater(agent: SessionSetup['agent'], until: number, signal: AbortSignal): Promise<void> {
  let wake!: () => void;
  const woken = new Promise<void>((done) => (wake = done));
  const timer = setTimeout(wake, Math.max(0, until - Date.now()));
  signal.addEventListener('abort', wake);
  await Promise.race([agent.backgroundSettled(), woken]);
  clearTimeout(timer);
  signal.removeEventListener('abort', wake);
}

/** Answers once and ends the session; returns the exit code: 0, 1 for a failure, 130 when it was stopped. */
export async function runOneShot(session: SessionSetup, { formats, headless, prompt, piped, version, input }: OneShotInput): Promise<number> {
  const { agent, approver, term, app, values, hub, skills, plugins, style, profile, mainAgent, tree, cwd } = session;
  const started = Date.now();
  const turn = new AbortController();
  /** The work on the message being answered; a request of the program can stop it alone. */
  let current = new AbortController();
  const stop = () => {
    turn.abort();
    current.abort();
    term.cancelQuestion();
  };
  term.onInterrupt = stop;
  term.onEscape = stop;
  term.inputLocked = true; // only approval prompts read the keyboard
  app.events.on('SIGINT', stop);
  headless?.init({
    sessionId: agent.sessionId,
    cwd,
    model: profile.model,
    tools: agent.toolNames,
    mcpServers: hub.statuses.map((status) => ({ name: status.name, status: status.state })),
    permissionMode: permissionModeInForce(approver),
    slashCommands: skills.filter((skill) => skill.userInvocable).map((skill) => skill.name),
    agents: agent.subAgents.map((item) => item.name),
    skills: skills.map((skill) => skill.name),
    plugins: plugins.map((plugin) => ({ name: plugin.name, path: plugin.root })),
    outputStyle: style?.name ?? 'default',
    version,
  });
  /** Writes a control line to the output stream, beside the messages. */
  const sendLine = (line: Record<string, unknown>) => void app.stdout.write(`${JSON.stringify(line)}\n`);
  // A program that shows the conversation is given what an earlier one held, when it goes on with it.
  if (term.remote && agent.messages.length) sendLine({ type: 'system', subtype: 'history', session_id: agent.sessionId, messages: historyOf(agent.messages) });
  let interrupted = false;
  /** The messages of the turns whose "result" is written: what a window that loads again is given (see `ControlTarget.history`). */
  let reported = [...agent.messages];
  const target = sessionControl(session, {
    interrupt: () => {
      interrupted = true;
      current.abort();
      term.cancelQuestion();
    },
    signal: turn.signal,
    findRecorder: app.findRecorder,
    history: () => historyOf(reported),
  });
  const control = (id: string, request: Record<string, unknown>) =>
    answerControl(request, target).then(
      (answer) => sendLine(controlResponse(id, { answer })),
      (err: unknown) => sendLine(controlResponse(id, { error: messageOf(err) })),
    );
  const finish = async () => {
    app.events.off('SIGINT', stop);
    target.dispose();
    await session.finish('other');
  };

  /** Sends one message, as typed: "/skill words" and "/mcp__server__prompt words" work as in a session. */
  const sendOne = async (text: string, images: PastedImage[] = []): Promise<TurnResult> => {
    const { signal } = current;
    const expanded = values['disable-slash-commands'] ? undefined : await expandSlash(text, { agent, hub }, signal);
    if (!expanded) return agent.send(text, signal, { images });
    if ('done' in expanded) return 'ok';
    return agent.send(expanded.send, signal, { images: [...images, ...(expanded.images ?? [])], grant: expanded.grant, skill: expanded.skill });
  };

  let result: TurnResult = 'ok';
  const errors: string[] = [];
  const answers = () => agent.messages.filter((message) => message.role === 'assistant').length;
  /** Where a run started: the result counts what came after, not what a resumed conversation held already. */
  const mark = () => ({ at: Date.now(), usage: { ...agent.usage }, cost: agent.cost, answers: answers() });
  const report = (since: ReturnType<typeof mark>, outcome: TurnResult, structured?: unknown) => {
    reported = [...agent.messages];
    headless?.result({
      sessionId: agent.sessionId,
      ok: outcome === 'ok' && !agent.ranOutOfSteps,
      subtype: agent.ranOutOfSteps ? 'error_max_turns' : outcome === 'ok' ? 'success' : 'error_during_execution',
      interrupted: outcome === 'aborted',
      result: agent.lastAnswer(),
      started: since.at,
      turns: answers() - since.answers,
      usage: lessUsage(agent.usage, since.usage),
      cost: agent.cost - since.cost,
      structured,
      errors,
    });
  };
  let since = mark();
  try {
    if (input) {
      // One user message per line; each is answered, with a result of its own, before the next is taken.
      // Requests of the program and answers to questions are handled as they come, also meanwhile.
      const stream = input;
      stream.handleRequests((id, request) => void control(id, request));
      // A program that answers the questions and has gone, such as an editor that crashed, cannot
      // answer any more nor read what is done for it: the work stops, and is not finished unwatched.
      if (term.remote) stream.whenClosed(stop);
      for (let message = await stream.next(); message; message = await stream.next()) {
        current = new AbortController();
        interrupted = false;
        since = mark();
        result = await sendOne(message.text, message.images.map((image, i) => ({ label: `[Image #${i + 1}]`, image })));
        report(since, result);
        if (turn.signal.aborted) break;
        // A program that asks the questions keeps the conversation going after a failure, as after an interruption it asked for.
        if (result !== 'ok' && !term.remote && !interrupted) break;
      }
    } else {
      // The first message of an agent counts only when nothing else was given.
      const text = [values.print, prompt, piped].filter(Boolean).join('\n\n') || mainAgent?.initialPrompt || '';
      if (!text) throw new ConfigError('No prompt given. Usage: brain -p "your question"');
      result = await sendOne(text);
    }
  } catch (err) {
    await finish();
    throw new ConfigError(messageOf(err));
  }
  // Reports of sub-agents in the background go to the model; while some still work, the next one to end is waited for.
  const waitUntil = Date.now() + app.backgroundWaitMs;
  while (result === 'ok' && !turn.signal.aborted && Date.now() < waitUntil) {
    const answered = await agent.sendReports(turn.signal);
    if (answered) result = answered;
    else if (agent.backgroundTasks.length) await settledOrLater(agent, waitUntil, turn.signal);
    else break;
  }
  // The result as data of a given shape.
  let structured: unknown;
  const schema = values['json-schema'];
  if (schema && result === 'ok') {
    try {
      structured = await agent.structured(readSchema(schema, app.cwd), turn.signal);
      if (formats.output === 'text') app.stdout.write(`${JSON.stringify(structured, null, 2)}\n`);
    } catch (err) {
      errors.push(`The structured output could not be made: ${messageOf(err)}`);
      result = 'error';
    }
  }
  // With a stream of messages each had its result already; otherwise the one run gets it now.
  if (formats.input !== 'stream-json') report({ ...since, at: started }, result, structured);
  for (const error of errors) term.log(pc.red(error));
  await finish();
  if (tree) app.stderr.write(pc.dim(`The work is in the worktree ${tree.path} (branch ${tree.branch}).\n`));
  if (result === 'ok' && !agent.ranOutOfSteps) return 0;
  return result === 'aborted' ? 130 : 1;
}
