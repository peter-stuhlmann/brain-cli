import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/main.js';
import { EFFORTS } from '../src/config.js';
import type { RecorderSpec } from '../src/voice.js';
import { PipeIn, runPiped, Sink, workspace, type Workspace } from './support/app-kit.js';

/** `brain -p --input-format stream-json --remote-questions` driven as the chat window of the editor drives it. */

let ws: Workspace;
beforeEach(async () => {
  ws = await workspace();
});
afterEach(async () => {
  await ws.close();
}, 40_000);

type Line = Record<string, unknown>;
const user = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
const STREAM = ['-p', '', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'];

/** brain on a stream that stays open: the test reads what it writes and answers. */
function startStream(argv: string[] = [], options: { loadPolicy?: () => Record<string, unknown>; events?: EventEmitter; findRecorder?: () => RecorderSpec | undefined } = {}) {
  const stdin = new PipeIn();
  const stdout = new Sink();
  const stderr = new Sink();
  const done = main([...STREAM, ...argv, ...ws.endpoint()], { cwd: ws.dir, env: ws.env(), chdir: () => undefined, stdin, stdout, stderr, ...options });
  const lines = (): Line[] => stdout.text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Line);
  /** Resolves with the first line, after `skip` of them, for which `test` holds. */
  const waitFor = async (test: (line: Line) => boolean, skip = 0): Promise<Line> => {
    for (let i = 0; i < 500; i++) {
      const found = lines().filter(test)[skip];
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Not written: ${stdout.text}`);
  };
  const send = (line: Line) => stdin.write(`${JSON.stringify(line)}\n`);
  const request = (id: string, body: Line) => send({ type: 'control_request', request_id: id, request: body });
  const answer = (id: unknown, response: Line) => send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
  const responseTo = (id: string) => waitFor((line) => line.type === 'control_response' && (line.response as Line).request_id === id).then((line) => line.response as Line);
  const question = (skip = 0) => waitFor((line) => line.type === 'control_request', skip).then((line): Line & { id: unknown } => ({ id: line.request_id, ...(line.request as Line) }));
  const results = (count: number) => waitFor((line) => line.type === 'result', count - 1).then(() => lines().filter((line) => line.type === 'result'));
  const end = async () => {
    stdin.end();
    return { code: await done, stderr: stderr.text };
  };
  /** Writes a line as it is, JSON or not. */
  const raw = (text: string) => stdin.write(`${text}\n`);
  return { lines, send, raw, request, answer, responseTo, question, results, end };
}

describe('questions on the stream', () => {
  it('asks for approval there, with the choices of the terminal, and goes on with the answer', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'echo remote-yes' } } }, { text: 'Ran it.' }];
    const brain = startStream(['--remote-questions']);
    brain.send(user('run it'));

    const asked = await brain.question();
    expect(asked).toMatchObject({ subtype: 'brain_choose', multi: false, initial: 0 });
    // What the terminal shows above the question goes with it: the command to run.
    expect(asked.context).toContain('echo remote-yes');
    expect((asked.choices as Line[]).map((choice) => choice.label)).toEqual(['Yes', expect.stringContaining("don't ask again"), 'No']);
    brain.answer(asked.id, { picked: [0] });

    const [result] = await brain.results(1);
    expect(result).toMatchObject({ subtype: 'success', result: 'Ran it.' });
    expect(JSON.stringify(brain.lines())).toContain('remote-yes');
    expect((await brain.end()).code).toBe(0);
  });

  it('takes no answer, an error and a choice it does not know as No', async () => {
    ws.model.script = [
      { tool: { name: 'shell', args: { command: 'echo a' } } },
      { tool: { name: 'shell', args: { command: 'echo b' } } },
      { tool: { name: 'shell', args: { command: 'echo c' } } },
      { text: 'Nothing ran.' },
    ];
    const brain = startStream(['--remote-questions']);
    brain.send(user('run them'));
    brain.answer((await brain.question(0)).id, {});
    brain.send({ type: 'control_response', response: { subtype: 'error', request_id: (await brain.question(1)).id, error: 'closed' } });
    brain.answer((await brain.question(2)).id, { picked: [7, 'x'] });

    const [result] = await brain.results(1);
    expect(result).toMatchObject({ subtype: 'success', result: 'Nothing ran.' });
    expect(result!.permission_denials).toHaveLength(3);
    await brain.end();
  });

  it('puts the questions of ask_user there, an answer of its own included', async () => {
    const questions = [
      { question: 'Which database?', options: [{ label: 'Postgres', description: 'relational' }, { label: 'Mongo' }] },
      { question: 'Which colours?', multiSelect: true, options: [{ label: 'red' }, { label: 'blue' }] },
    ];
    ws.model.script = [{ tool: { name: 'ask_user', args: { questions } } }, { text: 'Noted.' }];
    const brain = startStream(['--remote-questions']);
    brain.send(user('ask me'));

    const first = await brain.question(0);
    expect(first).toMatchObject({ title: 'Which database?', multi: false });
    expect(first.choices).toEqual([{ label: 'Postgres', hint: 'relational' }, { label: 'Mongo' }, { label: 'Something else: type it' }]);
    brain.answer(first.id, { picked: [2] });
    const own = await brain.question(1);
    expect(own).toMatchObject({ subtype: 'brain_question', prompt: 'Your answer:' });
    brain.answer(own.id, { answer: 'SQLite' });
    const second = await brain.question(2);
    expect(second).toMatchObject({ title: 'Which colours?', multi: true });
    brain.answer(second.id, { picked: [0, 1] });

    await brain.results(1);
    const toolResult = JSON.stringify(ws.model.requests.at(-1)!.body.messages);
    expect(toolResult).toContain('SQLite');
    expect(toolResult).toContain('red, blue');
    await brain.end();
  });

  it('withdraws a question when the work is interrupted, and answers the next message', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'echo never' } } }, { text: 'Second answer.' }];
    const brain = startStream(['--remote-questions']);
    brain.send(user('run it'));
    const asked = await brain.question();
    brain.request('stop-1', { subtype: 'interrupt' });

    expect(await brain.responseTo('stop-1')).toEqual({ subtype: 'success', request_id: 'stop-1', response: {} });
    expect(brain.lines()).toContainEqual({ type: 'control_cancel_request', request_id: asked.id });
    // An answer that comes too late is dropped.
    brain.answer(asked.id, { picked: [0] });
    const [first] = await brain.results(1);
    // Marked as stopped, not as failed: a window tells them apart.
    expect(first).toMatchObject({ is_error: true, interrupted: true });

    brain.send(user('and now?'));
    const results = await brain.results(2);
    expect(results[1]).toMatchObject({ subtype: 'success', result: 'Second answer.', interrupted: false });
    expect(JSON.stringify(brain.lines())).not.toContain('never\\n');
    await brain.end();
  });

  it('goes on after a message that failed', async () => {
    ws.model.script = [{ status: 500, error: 'down' }, { status: 500, error: 'down' }, { status: 500, error: 'down' }, { text: 'Back again.' }];
    const brain = startStream(['--remote-questions']);
    brain.send(user('first'));
    await brain.results(1);
    brain.send(user('second'));
    const results = await brain.results(2);
    expect(results.map((line) => line.is_error)).toEqual([true, false]);
    // A failure is no stop.
    expect(results.map((line) => line.interrupted)).toEqual([false, false]);
    expect((await brain.end()).code).toBe(0);
  });

  it('gives what an earlier conversation held when it goes on with it', async () => {
    ws.model.script = [{ text: 'First answer.' }, { text: 'Second answer.' }];
    const first = startStream(['--remote-questions']);
    first.send(user('first question'));
    const [result] = await first.results(1);
    await first.end();
    expect(first.lines().some((line) => line.subtype === 'history')).toBe(false);

    const second = startStream(['--remote-questions', '--resume', String(result!.session_id)]);
    second.send(user('second question'));
    await second.results(1);
    const history = second.lines().find((line) => line.subtype === 'history');
    expect(history).toMatchObject({
      type: 'system',
      messages: [
        { role: 'user', content: [{ type: 'text', text: expect.stringContaining('first question') }] },
        { role: 'assistant', content: [{ type: 'text', text: 'First answer.' }] },
      ],
    });
    expect(second.lines().findIndex((line) => line.subtype === 'history')).toBe(1);
    await second.end();
  });

  it('says what the conversation holds when asked, also in the middle of the work, for a window that loaded again', async () => {
    ws.model.script = [{ text: 'First answer.' }, { tool: { name: 'shell', args: { command: 'echo later' } } }, { text: 'Done.' }];
    const brain = startStream(['--remote-questions']);
    // Before anything was said it holds nothing.
    brain.request('h0', { subtype: 'brain_history' });
    expect((await brain.responseTo('h0')).response).toEqual({ messages: [] });
    brain.send(user('first question'));
    await brain.results(1);
    brain.send(user('run it'));
    await brain.question();
    brain.request('h1', { subtype: 'brain_history' });
    const finished = [
      { role: 'user', content: [{ type: 'text', text: expect.stringContaining('first question') }] },
      { role: 'assistant', content: [{ type: 'text', text: 'First answer.' }] },
    ];
    // The turn that runs is not in it: the window has its lines, and its end comes as they do.
    expect((await brain.responseTo('h1')).response).toEqual({ messages: finished });
    // Asking changed nothing: the question still waits, and the work goes on with its answer.
    brain.answer((await brain.question()).id, { picked: [0] });
    expect((await brain.results(2))[1]).toMatchObject({ subtype: 'success', result: 'Done.' });
    brain.request('h2', { subtype: 'brain_history' });
    const { messages } = (await brain.responseTo('h2')).response as { messages: Line[] };
    expect(messages.slice(0, 3)).toEqual([...finished, { role: 'user', content: [{ type: 'text', text: expect.stringContaining('run it') }] }]);
    expect(messages.at(-1)).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Done.' }] });
    await brain.end();
  });

  it('leaves a turn out that is stored but whose result is not written yet, as while its Stop hook runs', async () => {
    ws.write('stop.js', "process.stdin.resume(); process.stdin.on('end', () => { require('fs').writeFileSync('stopping', ''); setTimeout(() => process.exit(0), 1500); });\n");
    const settings = ws.write('stop-settings.json', JSON.stringify({ hooks: { Stop: [{ command: 'node stop.js' }] } }));
    ws.model.script = [{ text: 'Stored.' }];
    const brain = startStream(['--remote-questions', '--settings', settings]);
    brain.send(user('store it'));
    const stopping = join(ws.dir, 'stopping');
    for (let waited = 0; !existsSync(stopping); waited += 20) {
      expect(waited).toBeLessThan(10_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    brain.request('during', { subtype: 'brain_history' });
    expect((await brain.responseTo('during')).response).toEqual({ messages: [] });
    await brain.results(1);
    brain.request('after', { subtype: 'brain_history' });
    expect((await brain.responseTo('after')).response).toEqual({ messages: [expect.objectContaining({ role: 'user' }), { role: 'assistant', content: [{ type: 'text', text: 'Stored.' }] }] });
    await brain.end();
  });

  it('needs a stream to read the answers from', async () => {
    const r = await runPiped(['-p', 'x', '--remote-questions', ...ws.endpoint()], { cwd: ws.dir, env: ws.env() });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--remote-questions needs --input-format stream-json');
  });
});

describe('requests of the program', () => {
  it('interrupts the work on a message also without --remote-questions, and goes on with the next', async () => {
    ws.model.script = [{ text: 'Too late.', delayMs: 3000 }, { text: 'Next one.' }];
    const brain = startStream();
    brain.send(user('slow'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    brain.request('i', { subtype: 'interrupt' });
    const [first] = await brain.results(1);
    expect(first).toMatchObject({ is_error: true });
    brain.send(user('fast'));
    const results = await brain.results(2);
    expect(results[1]).toMatchObject({ result: 'Next one.' });
    await brain.end();
  });

  it('ends the run on Ctrl+C, though the stream stays open', async () => {
    ws.model.script = [{ text: 'Too late.', delayMs: 3000 }];
    const events = new EventEmitter();
    const brain = startStream([], { events });
    brain.send(user('slow'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    events.emit('SIGINT');
    const [result] = await brain.results(1);
    expect(result).toMatchObject({ is_error: true });
    expect((await brain.end()).code).toBe(130);
  });

  it('sets the permission mode, and says what is wrong with a request', async () => {
    const brain = startStream();
    brain.request('a', { subtype: 'set_permission_mode', mode: 'acceptEdits' });
    brain.request('b', { subtype: 'set_permission_mode', mode: 'plan' });
    brain.request('c', { subtype: 'set_permission_mode', mode: 'bypassPermissions' });
    brain.request('d', { subtype: 'set_permission_mode', mode: 'dontAsk' });
    brain.request('e', { subtype: 'set_permission_mode', mode: 'default' });
    brain.request('f', { subtype: 'set_permission_mode', mode: 'wild' });
    brain.request('g', { subtype: 'set_permission_mode' });
    brain.request('h', { subtype: 'initialize' });
    brain.request('i', { subtype: 'teleport' });

    expect((await brain.responseTo('a')).response).toEqual({ mode: 'acceptEdits' });
    expect((await brain.responseTo('b')).response).toEqual({ mode: 'plan' });
    expect((await brain.responseTo('c')).response).toEqual({ mode: 'bypassPermissions' });
    expect((await brain.responseTo('d')).response).toEqual({ mode: 'dontAsk' });
    expect((await brain.responseTo('e')).response).toEqual({ mode: 'default' });
    expect(await brain.responseTo('f')).toMatchObject({ subtype: 'error', error: expect.stringContaining('Unknown permission mode "wild"') });
    expect(await brain.responseTo('g')).toMatchObject({ subtype: 'error', error: 'set_permission_mode needs a "mode".' });
    expect((await brain.responseTo('h')).response).toEqual({});
    expect(await brain.responseTo('i')).toMatchObject({ subtype: 'error', error: 'Unknown control request "teleport".' });
    await brain.end();
  });

  it('does not allow everything where the administrator switched that off', async () => {
    const brain = startStream([], { loadPolicy: () => ({ permissions: { disableBypassPermissionsMode: 'disable' } }) });
    brain.request('x', { subtype: 'set_permission_mode', mode: 'bypassPermissions' });
    expect(await brain.responseTo('x')).toMatchObject({ subtype: 'error', error: expect.stringContaining('switched off by an administrator') });
    await brain.end();
  });

  it('lists the models and switches to another one', async () => {
    ws.model.script = [{ text: 'From the other model.' }];
    const brain = startStream();
    brain.request('list', { subtype: 'brain_models' });
    const listed = (await brain.responseTo('list')).response as Line;
    expect(listed.current).toBe('m');
    expect(listed.models).toContain('m');

    brain.request('switch', { subtype: 'set_model', model: ' other-model ' });
    expect((await brain.responseTo('switch')).response).toMatchObject({ model: 'other-model' });
    brain.request('empty', { subtype: 'set_model', model: ' ' });
    expect(await brain.responseTo('empty')).toMatchObject({ subtype: 'error', error: 'set_model needs a "model".' });

    brain.send(user('hello'));
    await brain.results(1);
    expect(ws.model.requests.at(-1)!.body.model).toBe('other-model');
    await brain.end();
  });
});

describe('what the chat window offers', () => {
  /** A recorder that writes its file when its input ends, as the one of Windows does. */
  const nodeRecorder: RecorderSpec = {
    name: 'node',
    file: process.execPath,
    args: (out) => ['-e', `process.stdin.resume(); process.stdin.on('end', () => require('fs').writeFileSync(${JSON.stringify(out)}, 'RIFF-speech'));`],
    stop: { input: '\n' },
  };
  /** A model that hears: what it is sent as audio, it writes down. */
  const hearing = () => ws.writeConfig({ default: 'hear', profiles: { hear: { provider: 'openai-compatible', model: 'm', baseURL: 'http://unused', capabilities: { m: { audio: true } } } } });
  const response = async (brain: ReturnType<typeof startStream>, id: string, request: Line) => {
    brain.request(id, request);
    return brain.responseTo(id);
  };

  it('says what the session offers, and sets the effort the model is asked with', async () => {
    ws.model.script = [{ text: 'Thought hard.' }];
    const brain = startStream([], { findRecorder: () => nodeRecorder });
    expect((await response(brain, 's', { subtype: 'brain_status' })).response).toEqual({ model: 'm', effort: 'auto', efforts: ['auto', ...EFFORTS], images: true, voice: false, web: 'on' });
    expect((await response(brain, 'e', { subtype: 'set_effort', effort: 'High' })).response).toMatchObject({ effort: 'high' });
    brain.send(user('think'));
    await brain.results(1);
    expect(ws.model.requests.at(-1)!.body.reasoning_effort).toBe('high');
    expect((await response(brain, 'a', { subtype: 'set_effort', effort: 'auto' })).response).toMatchObject({ effort: 'auto' });
    expect(await response(brain, 'x', { subtype: 'set_effort', effort: 'loud' })).toMatchObject({ subtype: 'error', error: expect.stringContaining('Unknown effort "loud"') });
    expect(await response(brain, 'y', { subtype: 'set_effort' })).toMatchObject({ subtype: 'error', error: 'set_effort needs an "effort".' });
    await brain.end();
  });

  it('switches the web tools off and on', async () => {
    ws.model.script = [{ text: 'Offline.' }, { text: 'Online.' }];
    const brain = startStream();
    const toolsAsked = () => ((ws.model.requests.at(-1)!.body.tools ?? []) as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
    expect((await response(brain, 'off', { subtype: 'set_web', enabled: false })).response).toMatchObject({ web: 'off' });
    brain.send(user('no web'));
    await brain.results(1);
    expect(toolsAsked()).not.toContain('web_fetch');
    expect(toolsAsked()).toContain('read_file');
    expect((await response(brain, 'on', { subtype: 'set_web', enabled: true })).response).toMatchObject({ web: 'on' });
    brain.send(user('web again'));
    await brain.results(2);
    expect(toolsAsked()).toContain('web_search');
    expect(await response(brain, 'bad', { subtype: 'set_web', enabled: 'yes' })).toMatchObject({ subtype: 'error', error: 'set_web needs "enabled", true or false.' });
    await brain.end();
  });

  it('has no web to switch where the tools are not allowed', async () => {
    const brain = startStream(['--disallowedTools', 'web_fetch,web_search']);
    expect((await response(brain, 's', { subtype: 'brain_status' })).response).toMatchObject({ web: 'none' });
    expect((await response(brain, 'on', { subtype: 'set_web', enabled: true })).response).toMatchObject({ web: 'none' });
    // Switched "off" as well, they stay what they are: not there, rather than off and back.
    expect((await response(brain, 'off', { subtype: 'set_web', enabled: false })).response).toMatchObject({ web: 'none' });
    await brain.end();
  });

  it('records speech and gives what the model heard; once at a time, and thrown away on request', async () => {
    hearing();
    ws.model.script = [{ text: ' fix the tests ' }];
    const brain = startStream([], { findRecorder: () => nodeRecorder });
    expect((await response(brain, 's', { subtype: 'brain_status' })).response).toMatchObject({ voice: true });
    expect((await response(brain, 'r1', { subtype: 'brain_record', action: 'start' })).response).toEqual({ recording: true });
    expect(await response(brain, 'r2', { subtype: 'brain_record', action: 'start' })).toMatchObject({ subtype: 'error', error: 'A recording runs already.' });
    expect((await response(brain, 'r3', { subtype: 'brain_record', action: 'stop' })).response).toEqual({ text: 'fix the tests' });
    expect(JSON.stringify(ws.model.requests.at(-1)!.body)).toContain('Write down exactly what is said');
    expect(await response(brain, 'r4', { subtype: 'brain_record', action: 'stop' })).toMatchObject({ subtype: 'error', error: 'No recording runs.' });
    expect((await response(brain, 'r5', { subtype: 'brain_record', action: 'start' })).response).toEqual({ recording: true });
    expect((await response(brain, 'r6', { subtype: 'brain_record', action: 'cancel' })).response).toEqual({ recording: false });
    expect((await response(brain, 'r7', { subtype: 'brain_record', action: 'cancel' })).response).toEqual({ recording: false });
    expect(await response(brain, 'r8', { subtype: 'brain_record', action: 'pause' })).toMatchObject({ subtype: 'error', error: expect.stringContaining('start, stop or cancel') });
    // A recording that still runs when the stream ends is thrown away.
    await response(brain, 'r9', { subtype: 'brain_record', action: 'start' });
    expect((await brain.end()).code).toBe(0);
  });

  it('says what is missing for speech input', async () => {
    const deaf = startStream([], { findRecorder: () => nodeRecorder });
    expect(await response(deaf, 'r', { subtype: 'brain_record', action: 'start' })).toMatchObject({ subtype: 'error', error: expect.stringContaining('needs a model that writes down speech') });
    await deaf.end();

    hearing();
    const silent = startStream([], { findRecorder: () => undefined });
    expect((await response(silent, 's', { subtype: 'brain_status' })).response).toMatchObject({ voice: false });
    expect(await response(silent, 'r', { subtype: 'brain_record', action: 'start' })).toMatchObject({ subtype: 'error', error: expect.stringContaining('Nothing on this system can record from the microphone') });
    await silent.end();
  });

  it('looks on the system for a way to record, unless it is told one', async () => {
    hearing();
    // Only looked for, nothing is recorded: whether this system has a recorder decides "voice".
    const brain = startStream();
    expect(typeof ((await response(brain, 's', { subtype: 'brain_status' })).response as Line).voice).toBe('boolean');
    await brain.end();
  });

  it('throws the recording away when the model that hears is gone before it ends', async () => {
    hearing();
    const brain = startStream([], { findRecorder: () => nodeRecorder });
    await response(brain, 'r1', { subtype: 'brain_record', action: 'start' });
    await response(brain, 'm', { subtype: 'set_model', model: 'deaf-model' });
    expect(await response(brain, 'r2', { subtype: 'brain_record', action: 'stop' })).toMatchObject({ subtype: 'error', error: 'The model that writes down speech is gone.' });
    await brain.end();
  });
});

describe('a program faster than brain, or a bot', () => {
  /** Requests sent at once, without waiting for any answer; resolves with the answers by id. */
  const burst = async (brain: ReturnType<typeof startStream>, requests: Array<[string, Line]>) => {
    for (const [id, body] of requests) brain.request(id, body);
    const answers = await Promise.all(requests.map(([id]) => brain.responseTo(id)));
    return Object.fromEntries(requests.map(([id], i) => [id, answers[i]!]));
  };
  const controlIds = (brain: ReturnType<typeof startStream>) => brain.lines().flatMap((line) => (line.type === 'control_response' ? [String((line.response as Line).request_id)] : []));

  it('answers every request of a burst once, and ends in the state asked for last', async () => {
    const brain = startStream();
    const requests: Array<[string, Line]> = [];
    for (let i = 0; i < 40; i++) {
      requests.push([`e${i}`, { subtype: 'set_effort', effort: i % 2 ? 'high' : 'low' }]);
      requests.push([`w${i}`, { subtype: 'set_web', enabled: i % 2 === 0 }]);
      requests.push([`s${i}`, { subtype: 'brain_status' }]);
      requests.push([`i${i}`, { subtype: 'interrupt' }]);
    }
    const answers = await burst(brain, requests);
    expect(Object.values(answers).every((answer) => answer.subtype === 'success')).toBe(true);
    expect(controlIds(brain).sort()).toEqual(requests.map(([id]) => id).sort());
    expect(answers.s39!.response).toMatchObject({ effort: 'high', web: 'off' });
    await brain.end();
  });

  it('answers a request id used twice twice, and drops answers to questions it never asked', async () => {
    ws.model.script = [{ text: 'Still here.' }];
    const brain = startStream(['--remote-questions']);
    brain.request('same', { subtype: 'brain_status' });
    brain.request('same', { subtype: 'set_effort', effort: 'low' });
    brain.answer('brain-99', { picked: [0] });
    brain.answer(undefined, { picked: [0] });
    brain.send({ type: 'control_response' });
    brain.send({ type: 'control_request', request: { subtype: 'interrupt' } });
    brain.send(user('hello'));
    await brain.results(1);
    expect(controlIds(brain)).toEqual(['same', 'same']);
    expect((await brain.end()).code).toBe(0);
  });

  it('switches the model in the order asked, though the hooks of the first switch take longer', async () => {
    ws.write('hook.js', "let input = ''; process.stdin.on('data', (chunk) => (input += chunk)); process.stdin.on('end', () => { const { to_model } = JSON.parse(input); if (to_model === 'kept') { process.stderr.write('not this one'); process.exit(2); } setTimeout(() => process.exit(0), to_model === 'slow' ? 1500 : 0); });\n");
    const settings = ws.write('hook-settings.json', JSON.stringify({ hooks: { PreModelSwitch: [{ command: 'node hook.js' }] } }));
    const brain = startStream(['--settings', settings]);
    const answers = await burst(brain, [
      ['slow', { subtype: 'set_model', model: 'slow' }],
      ['fast', { subtype: 'set_model', model: 'fast' }],
      ['kept', { subtype: 'set_model', model: 'kept' }],
    ]);
    expect(controlIds(brain)).toEqual(['slow', 'fast', 'kept']);
    expect(answers.fast!.response).toMatchObject({ model: 'fast' });
    // A hook that keeps the model says why, and the model stays the one before.
    expect(answers.kept).toMatchObject({ subtype: 'error', error: 'A hook keeps the model as it is: not this one' });
    expect((await burst(brain, [['now', { subtype: 'brain_status' }]])).now!.response).toMatchObject({ model: 'fast' });
    await brain.end();
  });

  it('records, stops, records again and throws it away, all asked at once', async () => {
    ws.writeConfig({ default: 'hear', profiles: { hear: { provider: 'openai-compatible', model: 'm', baseURL: 'http://unused', capabilities: { m: { audio: true } } } } });
    ws.model.script = [{ text: 'first words' }];
    const recorder: RecorderSpec = {
      name: 'node',
      file: process.execPath,
      args: (out) => ['-e', `process.stdin.resume(); process.stdin.on('end', () => require('fs').writeFileSync(${JSON.stringify(out)}, 'RIFF-speech'));`],
      stop: { input: '\n' },
    };
    const brain = startStream([], { findRecorder: () => recorder });
    const answers = await burst(brain, [
      ['start-1', { subtype: 'brain_record', action: 'start' }],
      ['stop-1', { subtype: 'brain_record', action: 'stop' }],
      ['start-2', { subtype: 'brain_record', action: 'start' }],
      ['start-3', { subtype: 'brain_record', action: 'start' }],
      ['cancel-2', { subtype: 'brain_record', action: 'cancel' }],
      ['stop-2', { subtype: 'brain_record', action: 'stop' }],
    ]);
    expect(answers['start-1']!.response).toEqual({ recording: true });
    expect(answers['stop-1']!.response).toEqual({ text: 'first words' });
    expect(answers['start-2']!.response).toEqual({ recording: true });
    expect(answers['start-3']).toMatchObject({ subtype: 'error', error: 'A recording runs already.' });
    expect(answers['cancel-2']!.response).toEqual({ recording: false });
    expect(answers['stop-2']).toMatchObject({ subtype: 'error', error: 'No recording runs.' });
    expect((await brain.end()).code).toBe(0);
  });

  it('stops the work when the stream ends while a question waits: the program that would answer is gone', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'echo never-run' } } }, { text: 'Went on unwatched.' }];
    const brain = startStream(['--remote-questions']);
    brain.send(user('run it'));
    brain.send(user('and then this'));
    const asked = await brain.question();
    const ended = await brain.end();
    expect(ended.code).toBe(130);
    expect(brain.lines()).toContainEqual({ type: 'control_cancel_request', request_id: asked.id });
    // The message waiting behind it is not taken either.
    expect(brain.lines().filter((line) => line.type === 'result')).toEqual([expect.objectContaining({ subtype: 'error_during_execution', interrupted: true })]);
    expect(JSON.stringify(brain.lines())).not.toContain('Went on unwatched.');
    expect(JSON.stringify(brain.lines())).not.toContain('never-run\\n');
  });

  it('withdraws a waiting question when a line cannot be read, and ends with the problem', async () => {
    ws.model.script = [{ tool: { name: 'shell', args: { command: 'echo never-run' } } }, { text: 'Did not run it.' }];
    const brain = startStream(['--remote-questions']);
    brain.send(user('run it'));
    const asked = await brain.question();
    brain.raw('{ not json');
    await brain.results(1);
    expect(brain.lines()).toContainEqual({ type: 'control_cancel_request', request_id: asked.id });
    const ended = await brain.end();
    expect(ended.code).toBe(1);
    expect(ended.stderr).toContain('not JSON');
  });

  it('takes messages sent in a burst one after the other, each with its own result', async () => {
    ws.model.script = Array.from({ length: 12 }, (_, i) => ({ text: `answer ${i}` }));
    const brain = startStream(['--remote-questions']);
    for (let i = 0; i < 12; i++) brain.send(user(`message ${i}`));
    const results = await brain.results(12);
    expect(results.map((line) => line.result)).toEqual(Array.from({ length: 12 }, (_, i) => `answer ${i}`));
    await brain.end();
  });
});
