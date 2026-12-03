import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CHAT_FLAGS, ChatSession, isSessionId, startBrain, type BrainProcess } from '../vscode-extension/src/chat-session.js';
import { chatPage, CHAT_VIEW } from '../vscode-extension/src/chat-view.js';
import { FakeWebview, Range, textEditor, until, Uri, useIdeSandbox, type FakeEditor, type FakeWebviewHolder } from './support/int-ide-fake-editor.js';

/** The chat window of the extension: brain as a process, and the webview that shows it, on the stand-in for VS Code. */

// The programs run for real; the calls of `execFile` are recorded, to tell which way brain was ended.
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return { ...real, execFile: vi.fn(real.execFile) };
});

/** A brain that does what the test says: it reads what it is sent, and writes what the test makes it write. */
class FakeBrain extends EventEmitter implements BrainProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  constructor(
    readonly command: string,
    readonly args: string[],
    readonly options: { cwd: string; env: NodeJS.ProcessEnv },
  ) {
    super();
  }
  /** The lines brain was sent, as JSON. */
  get received(): Array<Record<string, unknown>> {
    const text = String(this.stdin.read() ?? '');
    this.buffer += text;
    return this.buffer.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  private buffer = '';
  write(line: unknown): void {
    this.stdout.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`);
  }
  kill(): void {
    this.killed = true;
  }
}

const sandbox = useIdeSandbox();

/** The extension with a fake brain: every start is recorded. */
async function startChat(options: { platform?: NodeJS.Platform } = {}) {
  const brains: FakeBrain[] = [];
  const started = await sandbox.start([sandbox.work], {
    selectionSettleMs: 10,
    heartbeatMs: 20,
    env: { BRAIN_CONFIG_DIR: sandbox.home, PATH: 'somewhere' },
    platform: options.platform ?? 'linux',
    startBrain: (command, args, startOptions) => {
      const brain = new FakeBrain(command, args, startOptions);
      brains.push(brain);
      return brain;
    },
  });
  const view = started.fake.showView(CHAT_VIEW);
  const page = view.webview;
  /** What the extension told the page, of one type. */
  const told = (type: string) => page.posted.filter((message) => (message as { type: string }).type === type) as Array<Record<string, unknown>>;
  const last = () => brains.at(-1)!;
  /** What the extension told the page after its first `from` messages, but for the selection, which comes with every load. */
  const since = (from: number) => page.posted.slice(from).filter((message) => (message as { type: string }).type !== 'selection');
  return { ...started, brains, view, page, told, last, since };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 15));

/** A conversation as brain saves it once it holds a message: one that can be gone on with. */
function saveSession(id: string, fields: Record<string, unknown> = {}): void {
  const folder = join(sandbox.home, 'sessions');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${id}.json`), JSON.stringify({ cwd: sandbox.work, messages: [{ role: 'user', content: 'hi' }], title: id, updated: '1', ...fields }));
}

/** brain's answer to the request of the window with this id. */
const answer = (id: string, response: Record<string, unknown>) => ({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });

describe('the chat window in the side bar', () => {
  it('is a page with its own script and styles, and a policy that lets nothing else in', async () => {
    const { page, fake } = await startChat();
    expect([...fake.viewProviders.values()][0]!.options).toEqual({ webviewOptions: { retainContextWhenHidden: true } });
    expect(page.options).toMatchObject({ enableScripts: true });
    expect(page.options.localResourceRoots!.map((uri) => uri.fsPath)).toEqual([expect.stringMatching(/media$/), expect.stringMatching(/out$/)]);
    const nonce = /nonce-([^']+)'/.exec(page.html)![1]!;
    expect(page.html).toContain(`<script type="module" nonce="${nonce}" src="vscode-webview:`);
    expect(page.html).toContain("default-src 'none'");
    expect(page.html).toMatch(/out[\\/]web[\\/]webview[\\/]index\.js/);
    expect(page.html).toMatch(/media[\\/]chat\.css/);
  });

  it('is in the secondary side bar too, as a chat window with a brain of its own', async () => {
    const { fake, brains, view } = await startChat();
    const right = fake.showView('brain.chatSecondary');
    view.webview.send({ type: 'ready' });
    right.webview.send({ type: 'ready' });
    expect(right.webview.html).toMatch(/out[\\/]web[\\/]webview[\\/]index\.js/);
    expect(brains).toHaveLength(2);
  });

  it('starts brain once the page is ready, in the project, connected to this window', async () => {
    const { page, brains, bridge, told } = await startChat();
    page.send({ type: 'ready' });

    expect(brains).toHaveLength(1);
    expect(brains[0]!.command).toBe('brain');
    expect(brains[0]!.args).toEqual(CHAT_FLAGS);
    expect(brains[0]!.options.cwd).toBe(sandbox.work);
    expect(brains[0]!.options.env).toMatchObject({ BRAIN_IDE_PORT: String(bridge.port), PATH: 'somewhere' });
    expect(told('started')).toEqual([{ type: 'started', resumed: false, keep: false }]);
    expect(told('selection')).toEqual([{ type: 'selection', label: undefined }]);
  });

  it('passes on what brain writes, and the user messages and answers to brain', async () => {
    const { page, last, told } = await startChat();
    page.send({ type: 'ready' });
    last().write({ type: 'system', subtype: 'init', session_id: 'abc-1' });
    last().write('not json');
    last().write('[1,2]');
    last().write({ type: 'control_response', response: { request_id: 'unknown', subtype: 'success' } });
    page.send({ type: 'send', text: 'hello', images: [{ data: 'AAAA', mediaType: 'image/png' }] });
    page.send({ type: 'answer', id: 'brain-1', response: { picked: [0] } });
    await tick();

    expect(told('line').map((message) => message.line)).toEqual([
      { type: 'system', subtype: 'init', session_id: 'abc-1' },
      { type: 'control_response', response: { request_id: 'unknown', subtype: 'success' } },
    ]);
    expect(last().received).toEqual([
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] } },
      { type: 'control_response', response: { subtype: 'success', request_id: 'brain-1', response: { picked: [0] } } },
    ]);
  });

  it('asks brain for the mode, the model and the list of models, and tells the page what came of it', async () => {
    const { page, last, told } = await startChat();
    page.send({ type: 'ready' });
    const brain = last();
    page.send({ type: 'setMode', mode: 'plan' });
    page.send({ type: 'setModel', model: 'other' });
    page.send({ type: 'listModels' });
    page.send({ type: 'interrupt' });
    await tick();
    const [mode, model, models, stop] = brain.received;
    expect(mode).toEqual({ type: 'control_request', request_id: 'vscode-1', request: { subtype: 'set_permission_mode', mode: 'plan' } });
    expect(model).toMatchObject({ request: { subtype: 'set_model', model: 'other' } });
    expect(models).toMatchObject({ request: { subtype: 'brain_models' } });
    expect(stop).toMatchObject({ request: { subtype: 'interrupt' } });

    brain.write({ type: 'control_response', response: { subtype: 'success', request_id: 'vscode-1', response: { mode: 'plan' } } });
    brain.write({ type: 'control_response', response: { subtype: 'error', request_id: 'vscode-2', error: 'No such model.' } });
    brain.write({ type: 'control_response', response: { subtype: 'error', request_id: 'vscode-4' } });
    await until(() => told('control').length === 2, 'the page to be told');
    // brain ends before it answered the list: the page hears that nothing came.
    brain.emit('close', 1);
    await until(() => told('control').length === 3, 'the page to be told');

    expect(told('control')).toEqual([
      { type: 'control', subtype: 'set_permission_mode', ok: true, value: { mode: 'plan' } },
      { type: 'control', subtype: 'set_model', ok: false, value: {}, error: 'No such model.' },
      { type: 'control', subtype: 'brain_models', ok: false, value: {}, error: 'brain did not answer.' },
    ]);
    expect(told('exited')).toEqual([{ type: 'exited', code: 1, problem: '' }]);
  });

  it('asks brain for the effort, the web, the status and the recording', async () => {
    const { page, last, told } = await startChat();
    page.send({ type: 'ready' });
    const brain = last();
    page.send({ type: 'setEffort', effort: 'high' });
    page.send({ type: 'setWeb', on: false });
    page.send({ type: 'status' });
    page.send({ type: 'record', action: 'stop' });
    await tick();
    expect(brain.received.map((line) => line.request)).toEqual([
      { subtype: 'set_effort', effort: 'high' },
      { subtype: 'set_web', enabled: false },
      { subtype: 'brain_status' },
      { subtype: 'brain_record', action: 'stop' },
    ]);
    brain.write({ type: 'control_response', response: { subtype: 'success', request_id: 'vscode-4', response: { text: 'hello' } } });
    await until(() => told('control').length === 1, 'the page to be told');
    expect(told('control')).toEqual([{ type: 'control', subtype: 'brain_record', ok: true, value: { text: 'hello' } }]);
  });

  it('"Upload from computer": the files picked, images as images and the rest by name', async () => {
    const { page, fake, told } = await startChat();
    page.send({ type: 'pickFiles' });
    await tick();
    expect(fake.openDialogs).toEqual([{ canSelectMany: true, openLabel: 'Attach' }]);
    fake.picked = [];
    page.send({ type: 'pickFiles' });
    await tick();
    expect(told('picked')).toEqual([]);

    mkdirSync(join(sandbox.work, 'my docs'), { recursive: true });
    writeFileSync(join(sandbox.work, 'shot.PNG'), Buffer.from([1, 2, 3]));
    writeFileSync(join(sandbox.work, 'my docs', 'notes.md'), 'notes');
    writeFileSync(join(sandbox.work, 'huge.gif'), Buffer.alloc(5_000_001));
    const outside = join(sandbox.home, 'elsewhere.txt');
    writeFileSync(outside, 'x');
    fake.picked = [join(sandbox.work, 'shot.PNG'), join(sandbox.work, 'my docs', 'notes.md'), join(sandbox.work, 'huge.gif'), join(sandbox.work, 'gone.jpg'), outside];
    page.send({ type: 'pickFiles' });
    await until(() => told('picked').length === 1, 'the page to be told');
    expect(told('picked')[0]!.files).toEqual([
      { mention: '@shot.PNG', image: { mediaType: 'image/png', data: 'AQID' } },
      { mention: '@"my docs/notes.md"' },
      // Too large, or gone: brain says what is wrong with it when it is sent.
      { mention: '@huge.gif' },
      { mention: '@gone.jpg' },
      { mention: `@${outside.split('\\').join('/')}` },
    ]);
  });

  it('opens one dialog at a time, however often it is asked, and another once it closed, also after it failed', async () => {
    const { page, fake, told } = await startChat();
    let close!: () => void;
    fake.dialogGate = new Promise((resolve) => (close = resolve));
    fake.picked = [join(sandbox.work, 'a.ts')];
    for (let i = 0; i < 20; i++) page.send({ type: 'pickFiles' });
    await tick();
    expect(fake.openDialogs).toHaveLength(1);
    close();
    await until(() => told('picked').length === 1, 'the files picked');

    fake.dialogGate = Promise.reject(new Error('the dialog broke'));
    page.send({ type: 'pickFiles' });
    await tick();
    fake.dialogGate = undefined;
    page.send({ type: 'pickFiles' });
    await until(() => told('picked').length === 2, 'the files picked after the failure');
    expect(fake.openDialogs).toHaveLength(3);
  });

  it('tells the page when brain ends, with what it said on stderr, and starts it again on the same conversation', async () => {
    const { page, brains, last, told } = await startChat();
    saveSession('conv-7');
    page.send({ type: 'ready' });
    last().write({ type: 'system', subtype: 'init', session_id: 'conv-7' });
    last().stderr.write('x'.repeat(5000));
    last().stderr.write('\nThe API key was refused.\n');
    await tick();
    // "Start again" of an earlier end, clicked while brain runs, leaves it running.
    page.send({ type: 'restart' });
    expect(brains).toHaveLength(1);
    last().emit('close', 1);
    // A second end of the same process says nothing more.
    last().emit('close', 1);
    const [exited] = told('exited');
    expect(String(exited!.problem)).toMatch(/^x+\nThe API key was refused\.$/);
    expect(String(exited!.problem).length).toBeLessThanOrEqual(4000);

    page.send({ type: 'restart' });
    expect(brains[1]!.args).toEqual([...CHAT_FLAGS, '--resume', 'conv-7']);
    // A message to a brain that ended starts it again first.
    brains[1]!.emit('error', new Error('spawn brain ENOENT'));
    expect(told('exited').at(-1)).toEqual({ type: 'exited', code: null, problem: 'spawn brain ENOENT' });
    page.send({ type: 'send', text: 'again', images: [] });
    expect(brains).toHaveLength(3);
    expect(brains[2]!.args).toContain('conv-7');
    // The page still shows the conversation: it is told to keep it, and brain's history of it is not passed on.
    expect(told('started').at(-1)).toEqual({ type: 'started', resumed: true, keep: true });
    brains[2]!.write({ type: 'system', subtype: 'init', session_id: 'conv-7' });
    brains[2]!.write({ type: 'system', subtype: 'history', messages: [] });
    brains[2]!.write({ type: 'system', subtype: 'history', messages: ['later'] });
    await tick();
    expect(told('line').filter((message) => (message.line as { subtype?: string }).subtype === 'history')).toEqual([{ type: 'line', line: { type: 'system', subtype: 'history', messages: ['later'] } }]);
  });

  it('starts a new conversation, or an earlier one; the brain before is ended and heard no more', async () => {
    const { page, brains, told } = await startChat();
    page.send({ type: 'ready' });
    page.send({ type: 'newChat' });
    expect(brains[0]!.killed).toBe(true);
    // Its input ends as well: a brain that outlived the kill stops at the end of it.
    expect(brains[0]!.stdin.writableEnded).toBe(true);
    brains[0]!.write({ type: 'assistant', message: { content: [] } });
    brains[0]!.stderr.write('late');
    brains[0]!.emit('error', new Error('late'));
    brains[0]!.emit('close', 0);
    page.send({ type: 'resume', id: '20261128-1200-abcd' });
    page.send({ type: 'resume', id: '../../etc; rm' });
    // An id that would be read as an option of brain, such as one from a file named so.
    page.send({ type: 'resume', id: '--dangerously-skip-permissions' });
    page.send({ type: 'resume', id: '-y' });
    // An id that is no text at all, as a broken or hostile page may send: "undefined" is no conversation.
    page.send({ type: 'resume', id: undefined as unknown as string });
    page.send({ type: 'resume', id: ['x'] as unknown as string });
    await tick();

    expect(brains).toHaveLength(3);
    expect(brains[1]!.args).toEqual(CHAT_FLAGS);
    expect(brains[2]!.args).toEqual([...CHAT_FLAGS, '--resume', '20261128-1200-abcd']);
    expect(told('started')).toEqual([
      { type: 'started', resumed: false, keep: false },
      { type: 'started', resumed: false, keep: false },
      { type: 'started', resumed: true, keep: false },
    ]);
    expect(told('line')).toEqual([]);
    expect(told('exited')).toEqual([]);
  });

  it('passes on no answer that comes too late: of a brain ended since, or for a request nobody waits for', async () => {
    const { page, brains, told } = await startChat();
    page.send({ type: 'ready' });
    page.send({ type: 'listModels' });
    page.send({ type: 'status' });
    // A new conversation, before brain answered: its answers would be about the conversation before.
    page.send({ type: 'newChat' });
    await tick();
    brains[0]!.write({ type: 'control_response', response: { subtype: 'success', request_id: 'vscode-1', response: { models: ['old'] } } });
    await tick();
    expect(told('control')).toEqual([]);

    // The new brain answers a request it was never sent: it goes to the page as a line, which shows nothing for it.
    brains[1]!.write({ type: 'control_response', response: { subtype: 'success', request_id: 'vscode-1', response: {} } });
    brains[1]!.write({ type: 'control_response' });
    brains[1]!.write('[1, 2]');
    brains[1]!.write('not json at all');
    await tick();
    expect(told('control')).toEqual([]);
    expect(told('line').map((message) => (message.line as { type: string }).type)).toEqual(['control_response', 'control_response']);
  });

  it('lets no session id onto the command line that is not one of brain', async () => {
    expect(['20261128-135202-4vr6', 'conv-7', 'a.b_c'].every(isSessionId)).toBe(true);
    expect(['-y', '--resume', '.hidden', 'a b', 'a;b', '$(calc)', 'a&b', '', undefined, 3].some(isSessionId)).toBe(false);

    // A first line of brain with an id that is none: going on starts a new conversation instead.
    const { page, brains, last } = await startChat();
    page.send({ type: 'ready' });
    last().write({ type: 'system', subtype: 'init', session_id: '-y & calc' });
    await tick();
    last().emit('close', 1);
    page.send({ type: 'restart' });
    expect(brains[1]!.args).toEqual(CHAT_FLAGS);

    // The session itself takes none either, whoever asks it.
    const started: string[][] = [];
    const session = new ChatSession(
      (command, args, options) => {
        started.push(args);
        return new FakeBrain(command, args, options);
      },
      { line: () => undefined, exited: () => undefined },
    );
    session.open('brain', sandbox.work, {}, '--dangerously-skip-permissions');
    session.open('brain', sandbox.work, {}, 'conv-7');
    session.close();
    expect(started).toEqual([CHAT_FLAGS, [...CHAT_FLAGS, '--resume', 'conv-7']]);
  });

  it('shows a page that loads again in the middle of the work what brain finished, and what came of the turn that runs; brain goes on untouched', async () => {
    const { page, brains, last, told, since } = await startChat();
    page.send({ type: 'ready' });
    const brain = last();
    const init = { type: 'system', subtype: 'init', session_id: 'conv-9', model: 'm' };
    brain.write(init);
    // What a resumed brain held when it started is part of what it holds, not of a turn.
    brain.write({ type: 'system', subtype: 'history', messages: [{ role: 'user', content: [{ type: 'text', text: 'earlier' }] }] });
    page.send({ type: 'send', text: 'one', images: [] });
    page.send({ type: 'send', text: 'two', images: [] });
    const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
    brain.write(delta('Answer'));
    brain.write({ type: 'assistant', message: { content: [{ type: 'text', text: 'Answer one.' }] } });
    brain.write({ type: 'result', subtype: 'success' });
    // The turn of "two": what streamed is kept until the whole message comes.
    brain.write(delta('Let me'));
    const looked = { type: 'assistant', message: { content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 't1', name: 'shell', input: { command: 'ls' } }] } };
    brain.write(looked);
    const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } };
    brain.write(result);
    const summarized = { type: 'system', subtype: 'compact_boundary' };
    brain.write(summarized);
    const streaming = delta('Next');
    brain.write(streaming);
    const approval = { type: 'control_request', request_id: 'brain-1', request: { subtype: 'brain_choose', title: 'Run it?' } };
    brain.write(approval);
    brain.write({ type: 'control_request', request_id: 'brain-2', request: { subtype: 'brain_question' } });
    brain.write({ type: 'control_cancel_request', request_id: 'brain-2' });
    brain.write({ type: 'control_request', request_id: 'brain-3', request: { subtype: 'brain_question' } });
    await tick();
    page.send({ type: 'answer', id: 'brain-3', response: { answer: 'yes' } });
    const before = page.posted.length;

    // "Reload Webviews", twice in a row: each new page knows nothing; brain is asked what it holds.
    page.send({ type: 'ready' });
    page.send({ type: 'ready' });
    await tick();
    const asked = brain.received.filter((line) => line.type === 'control_request');
    expect(asked.map((line) => line.request)).toEqual([{ subtype: 'brain_history' }, { subtype: 'brain_history' }]);
    // What brain writes meanwhile is kept for the page, not passed on twice.
    brain.write(streaming);
    // The answer to the first page is for a page that is gone.
    brain.write(answer(String(asked[0]!.request_id), { messages: ['stale'] }));
    await tick();
    expect(since(before)).toEqual([]);
    const finished = [
      { role: 'user', content: [{ type: 'text', text: 'one' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Answer one.' }] },
    ];
    // The answer and the end of the turn come at once: the page is shown the turn as it was at the answer, then its end.
    const end = { type: 'result', subtype: 'success' };
    brain.stdout.write(`${JSON.stringify(answer(String(asked[1]!.request_id), { messages: finished }))}\n${JSON.stringify(end)}\n`);
    await until(() => (told('line').at(-1)?.line as { type?: string } | undefined)?.type === 'result', 'the end of the turn');

    expect(brains).toHaveLength(1);
    expect(brain.killed).toBe(false);
    expect(since(before)).toEqual([
      { type: 'started', resumed: true, keep: false },
      { type: 'line', line: init },
      { type: 'line', line: { type: 'system', subtype: 'history', messages: [...finished, { role: 'user', content: [{ type: 'text', text: 'two' }] }] } },
      { type: 'line', line: looked },
      { type: 'line', line: result },
      { type: 'line', line: summarized },
      { type: 'line', line: streaming },
      { type: 'line', line: streaming },
      // The question brain still waits for; the one withdrawn and the one answered are over.
      { type: 'line', line: approval },
      { type: 'busy', count: 1 },
      // From now on the page hears brain again.
      { type: 'line', line: end },
    ]);
  });

  it('shows a page that loads before brain held anything no history, and has no first line to show it yet', async () => {
    const { page, last, told } = await startChat();
    page.send({ type: 'ready' });
    // A message of images alone has no words to show again.
    page.send({ type: 'send', text: '', images: [{ data: 'AAAA', mediaType: 'image/png' }] });
    page.send({ type: 'ready' });
    await tick();
    last().write(answer('vscode-1', { messages: [] }));
    await until(() => told('busy').length === 1, 'the page to be told');
    expect(told('line')).toEqual([]);
    expect(told('started')).toEqual([
      { type: 'started', resumed: false, keep: false },
      { type: 'started', resumed: true, keep: false },
    ]);
    expect(told('busy')).toEqual([{ type: 'busy', count: 1 }]);
  });

  it('shows the end of a brain that ends while the page waits for what it holds, and starts none', async () => {
    const { page, brains, last, told } = await startChat();
    page.send({ type: 'ready' });
    page.send({ type: 'ready' });
    await tick();
    last().emit('close', 1);
    await until(() => told('exited').length === 1, 'the end to be told');
    expect(brains).toHaveLength(1);
    expect(told('busy')).toEqual([]);
    expect(told('started')).toHaveLength(1);
  });

  it.each([
    ['a saved conversation it goes on with', true, ['--resume', 'conv-9']],
    ['a conversation never saved, which it starts anew', false, []],
  ])('starts a brain older than the window again when the page loads again: %s', async (_, saved, resume) => {
    const { page, brains, last, told } = await startChat();
    if (saved) saveSession('conv-9');
    page.send({ type: 'ready' });
    last().write({ type: 'system', subtype: 'init', session_id: 'conv-9' });
    await tick();
    page.send({ type: 'ready' });
    await tick();
    // It knows no such request.
    last().write({ type: 'control_response', response: { subtype: 'error', request_id: 'vscode-1', error: 'Unknown control request "brain_history".' } });
    await until(() => brains.length === 2, 'brain to start again');
    expect(brains[0]!.killed).toBe(true);
    expect(brains[1]!.args).toEqual([...CHAT_FLAGS, ...resume]);
    expect(told('started').at(-1)).toEqual({ type: 'started', resumed: saved, keep: false });
  });

  it('stops waiting for what brain holds when another brain is started meanwhile', async () => {
    const { page, brains, last, told } = await startChat();
    page.send({ type: 'ready' });
    page.send({ type: 'ready' });
    page.send({ type: 'newChat' });
    last().write({ type: 'system', subtype: 'init', session_id: 'conv-new' });
    await until(() => told('line').length === 1, 'the new brain to be heard');
    brains[0]!.write(answer('vscode-1', { messages: ['old'] }));
    await tick();
    expect(told('busy')).toEqual([]);
  });

  it('keeps a conversation open in one chat window out of the others: two brains on it would overwrite each other', async () => {
    const { fake, view, brains } = await startChat();
    const right = fake.showView('brain.chatSecondary');
    saveSession('conv-1');
    saveSession('conv-2');
    view.webview.send({ type: 'ready' });
    right.webview.send({ type: 'ready' });
    brains[0]!.write({ type: 'system', subtype: 'init', session_id: 'conv-1' });
    await tick();
    const told = (type: string) => right.webview.posted.filter((message) => (message as { type: string }).type === type) as Array<Record<string, unknown>>;
    right.webview.send({ type: 'history' });
    await until(() => told('history').length === 1, 'the list of conversations');
    expect((told('history')[0]!.sessions as Array<{ id: string }>).map((session) => session.id)).toEqual(['conv-2']);
    // Asked for it all the same, as a list shown before the other window took it.
    right.webview.send({ type: 'resume', id: 'conv-1' });
    expect(brains).toHaveLength(2);
    // Once the other window's brain has ended, it is free.
    brains[0]!.emit('close', 0);
    right.webview.send({ type: 'resume', id: 'conv-1' });
    expect(brains[2]!.args).toEqual([...CHAT_FLAGS, '--resume', 'conv-1']);
  });

  it('takes no notice of the pipe to brain breaking: the end of brain says it', async () => {
    const { page, last, told } = await startChat();
    page.send({ type: 'ready' });
    last().stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    last().emit('close', 1);
    expect(told('exited')).toEqual([{ type: 'exited', code: 1, problem: '' }]);
  });

  it('uses the command of the settings, and leaves out the port while the bridge has none', async () => {
    const { page, last, fake, bridge } = await startChat();
    fake.settings['brain.command'] = ' node C:/brain/cli.js ';
    bridge.port = 0;
    page.send({ type: 'ready' });
    expect(last().command).toBe('node C:/brain/cli.js');
    expect(last().options.env.BRAIN_IDE_PORT).toBeUndefined();
  });

  it('works in the home folder when the window has no folder', async () => {
    const { page, last, fake } = await startChat();
    fake.api.workspace.workspaceFolders = undefined;
    page.send({ type: 'ready' });
    expect(last().options.cwd).toBe(homedir());
  });
});

describe('what the page asks of the editor', () => {
  it('lists the earlier conversations of this folder, the newest first', async () => {
    const { page, told } = await startChat();
    const folder = join(sandbox.home, 'sessions');
    mkdirSync(folder, { recursive: true });
    const save = (id: string, fields: Record<string, unknown>) => writeFileSync(join(folder, `${id}.json`), JSON.stringify({ cwd: sandbox.work, messages: [{ role: 'user', content: 'x' }], ...fields }));
    save('old', { title: 'Old one', updated: '2026-11-01T10:00:00Z' });
    save('new', { title: 'New one', name: 'Named', updated: '2026-11-28T10:00:00Z' });
    save('bare', {});
    save('elsewhere', { cwd: join(sandbox.work, 'other'), title: 'Elsewhere', updated: '2026-11-27T10:00:00Z' });
    save('empty', { messages: [], updated: '2026-11-27T10:00:00Z' });
    save('nocwd', { cwd: 3 });
    // A file whose name is no session id of brain: going on with it would put an option on brain's command line.
    save('-y', { title: 'Flag', updated: '2026-12-01T10:00:00Z' });
    writeFileSync(join(folder, 'old.files.json'), '{}');
    writeFileSync(join(folder, 'broken.json'), '{ not json');
    writeFileSync(join(folder, 'notes.txt'), 'x');

    page.send({ type: 'history' });
    await until(() => told('history').length === 1, 'the page to be told');
    expect(told('history')[0]!.sessions).toEqual([
      { id: 'new', title: 'Named', updated: '2026-11-28T10:00:00Z' },
      { id: 'old', title: 'Old one', updated: '2026-11-01T10:00:00Z' },
      { id: 'bare', title: '(untitled)', updated: '' },
    ]);
  });

  it('compares folders without case on Windows, and takes every folder when the window has none', async () => {
    const { page, told, fake } = await startChat({ platform: 'win32' });
    const folder = join(sandbox.home, 'sessions');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'a.json'), JSON.stringify({ cwd: sandbox.work.toUpperCase(), title: 'Shouting', messages: [1], updated: '1' }));
    page.send({ type: 'history' });
    await until(() => told('history').length === 1, 'the page to be told');
    expect(told('history')[0]!.sessions).toEqual([{ id: 'a', title: 'Shouting', updated: '1' }]);

    fake.api.workspace.workspaceFolders = undefined;
    writeFileSync(join(folder, 'b.json'), JSON.stringify({ cwd: '/anywhere', title: 'Anywhere', messages: [1], updated: '2' }));
    page.send({ type: 'history' });
    await until(() => told('history').length === 2, 'the page to be told');
    expect((told('history')[1]!.sessions as unknown[]).length).toBe(2);
  });

  it('says there is nothing when brain has no sessions folder', async () => {
    const { page, told } = await startChat();
    page.send({ type: 'history' });
    await until(() => told('history').length === 1, 'the page to be told');
    expect(told('history')[0]!.sessions).toEqual([]);
  });

  it('opens files the conversation names, at their line, and says so when one cannot be opened', async () => {
    const { page, fake } = await startChat();
    const file = sandbox.write('src/app.ts', 'a\nb\nc\n');
    page.send({ type: 'openFile', path: 'src/app.ts:2' });
    page.send({ type: 'openFile', path: file });
    page.send({ type: 'openFile', path: 'missing.ts' });
    await until(() => fake.messages.length === 1, 'the page to be told');

    expect(fake.shown).toEqual([
      { file: join(sandbox.work, 'src/app.ts'), options: { selection: new Range(1, 0, 1, 0) } },
      { file, options: {} },
    ]);
    expect(fake.messages).toEqual(['brain: missing.ts cannot be opened.']);
  });

  it('opens web pages in the browser, and nothing else', async () => {
    const { page, fake } = await startChat();
    page.send({ type: 'openLink', url: 'https://example.com/a?b=1' });
    page.send({ type: 'openLink', url: 'file:///etc/passwd' });
    page.send({ type: 'openLink', url: 'command:workbench.action.terminal.new' });
    await tick();
    expect(fake.opened).toEqual(['https://example.com/a?b=1']);
  });

  it('finds files for "@", relative to the project, the shortest first', async () => {
    const { page, fake, told } = await startChat();
    fake.files = [join(sandbox.work, 'src', 'deep', 'chat-view.ts'), join(sandbox.work, 'chat.ts'), join(sandbox.work, 'src', 'chat.ts'), join(sandbox.work, 'chat.js')];
    page.send({ type: 'findFiles', query: 'chat*{x}' });
    await until(() => told('files').length === 1, 'the page to be told');
    expect(fake.fileSearches).toEqual([{ include: '**/*chatx*', exclude: '**/{node_modules,.git,dist,out}/**', maxResults: 1000 }]);
    page.send({ type: 'findFiles', query: 'chat' });
    await until(() => told('files').length === 2, 'the page to be told');
    expect(told('files')[1]).toEqual({ type: 'files', query: 'chat', files: ['chat.js', 'chat.ts', 'src/chat.ts', 'src/deep/chat-view.ts'] });

    // More found than offered: the shortest are offered, wherever the editor found them.
    fake.files = [...Array.from({ length: 40 }, (_, i) => join(sandbox.work, 'src', 'deep', `chat-${i}.ts`)), join(sandbox.work, 'chat.ts')];
    page.send({ type: 'findFiles', query: 'chat' });
    await until(() => told('files').length === 3, 'the page to be told');
    const offered = told('files')[2]!.files as string[];
    expect(offered).toHaveLength(30);
    expect(offered[0]).toBe('chat.ts');

    // A search the editor cannot do gives the page nothing, and breaks nothing: the next one works.
    const known = fake.files;
    Object.defineProperty(fake, 'files', { configurable: true, get: () => { throw new Error('search failed'); } });
    page.send({ type: 'findFiles', query: 'chat' });
    await tick();
    Object.defineProperty(fake, 'files', { configurable: true, writable: true, value: known });
    page.send({ type: 'findFiles', query: 'chat' });
    await until(() => told('files').length === 4, 'the page to be told');
    expect(told('files')).toHaveLength(4);
  });

  it('opens the terminal the classic way', async () => {
    const { page, fake } = await startChat();
    page.send({ type: 'openTerminal' });
    expect(fake.terminals.map((terminal) => terminal.name)).toEqual(['brain']);
  });
});

describe('the selection, tabs and the end', () => {
  it('shows every window the file in front and the lines selected in it', async () => {
    const { fake, told } = await startChat();
    const file = sandbox.write('src/a.ts', 'one\ntwo\nthree\nfour\n');
    fake.front(textEditor(Uri.file(file), 'one\ntwo\nthree\nfour\n'));
    await until(() => told('selection').at(-1)?.label === 'a.ts', 'the page to be told');
    fake.select(new Range(1, 0, 2, 3));
    await until(() => told('selection').at(-1)?.label === 'a.ts:2-3', 'the page to be told');
    fake.select(new Range(1, 0, 1, 2));
    await until(() => told('selection').at(-1)?.label === 'a.ts:2', 'the page to be told');
  });

  it('opens a chat of its own in a tab, which ends its brain when closed', async () => {
    const { fake, brains } = await startChat();
    await fake.run('brain.openChat');
    const panel = fake.panels[0]! as FakeWebviewHolder;
    expect(panel.title).toBe('brain');
    expect(String(panel.iconPath)).toMatch(/media[\\/]brain\.svg$/);
    expect(panel.revealed).toBe(1);
    expect(panel.webview.html).toContain('<title>brain</title>');
    panel.webview.send({ type: 'ready' });
    expect(brains).toHaveLength(1);
    panel.close();
    expect(brains[0]!.killed).toBe(true);
  });

  it('does not tell a page that is gone, and ends every brain with the extension', async () => {
    const { page, brains, view, bridge, fake } = await startChat();
    page.send({ type: 'ready' });
    page.gone = true;
    brains[0]!.write({ type: 'system', subtype: 'status' });
    await tick();
    await fake.run('brain.openChat');
    fake.panels[0]!.webview.send({ type: 'ready' });
    view.close();
    expect(brains[0]!.killed).toBe(true);
    await bridge.deactivate();
    expect(brains[1]!.killed).toBe(true);
  });
});

describe('the session alone', () => {
  it('does nothing while brain does not run: requests get no answer', async () => {
    const session = new ChatSession(() => {
      throw new Error('not started');
    }, { line: () => undefined, exited: () => undefined });
    expect(session.running).toBe(false);
    expect(session.send('x', [])).toBe(false);
    session.answer('1', {});
    expect(await session.request('interrupt')).toBeUndefined();
    session.close();
  });

  it('starts the real program through the shell', async () => {
    const child = startBrain('node', ['--version'], { cwd: sandbox.work, env: process.env });
    let out = '';
    child.stdout.on('data', (chunk) => (out += String(chunk)));
    const code = await new Promise((resolve) => child.on('close', resolve));
    expect(code).toBe(0);
    expect(out).toMatch(/^v\d+/);
  });

  /** A session on a real program: a script of the sandbox, run with node through the shell. */
  const realSession = (code: string, start = startBrain) => {
    const lines: Array<Record<string, unknown>> = [];
    let ended: { code: number | null; problem: string } | undefined;
    const session = new ChatSession(start, { line: (line) => lines.push(line), exited: (exitCode, problem) => (ended = { code: exitCode, problem }) });
    const script = sandbox.write('program.js', code).split('\\').join('/');
    // Not in the sandbox: Windows keeps a folder busy while a shell that ends works in it.
    session.open(`node "${script}"`, tmpdir(), process.env);
    return { session, lines, ended: () => ended };
  };
  /** True while a process of this id runs. */
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('keeps what brain wrote last, and what it said on stderr, though it ends at once', async () => {
    const run = realSession("process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success' }) + '\\n'); process.stderr.write('last words'); process.exit(3);");
    await until(() => run.ended() !== undefined, 'brain to end');
    expect(run.lines).toEqual([{ type: 'result', subtype: 'success' }]);
    expect(run.ended()).toEqual({ code: 3, problem: 'last words' });
  });

  /**
   * Starts a brain that says its process id and runs until it is ended, and gives that id. Whatever
   * comes of the test, that brain does not outlive it: a test that fails would leave it running,
   * and with it the run of the tests.
   */
  const runningBrain = async (start = startBrain) => {
    const run = realSession("console.log(JSON.stringify({ pid: process.pid })); setInterval(() => undefined, 1000);", start);
    await until(() => run.lines.length === 1, 'brain to say who it is');
    const pid = Number(run.lines[0]!.pid);
    onTestFinished(() => {
      if (alive(pid)) process.kill(pid);
    });
    return { session: run.session, pid };
  };

  it('ends brain itself, not only the shell that started it', async () => {
    const { session, pid } = await runningBrain();
    expect(alive(pid)).toBe(true);
    session.close();
    await until(() => !alive(pid), 'brain to end');
  });

  it.each([
    ['Windows: the whole tree, with taskkill', 'win32', 1, 0],
    ['other systems: the process group, with a signal', 'linux', 0, 1],
  ] as const)('ends brain the way of %s, by the system it is told it runs on', async (_, platform, taskkills, groupSignals) => {
    // A program that ends by itself soon: the way of another system may not reach it here. That
    // the way of this system really ends brain is the test above.
    const child = startBrain('node', ['-e', '"setTimeout(() => {}, 2000)"'], { cwd: tmpdir(), env: process.env }, platform);
    const closed = new Promise((resolve) => child.on('close', resolve));
    vi.mocked(execFile).mockClear();
    const signals = vi.spyOn(process, 'kill');
    onTestFinished(() => signals.mockRestore());
    child.kill();
    // The tree of the shell, by its id.
    const calls = vi.mocked(execFile).mock.calls.filter(([file]) => file === 'taskkill');
    expect(calls).toHaveLength(taskkills);
    for (const [, args] of calls) expect(args).toEqual(['/pid', expect.stringMatching(/^\d+$/), '/T', '/F']);
    // The group of the shell: a negative id names it.
    const toGroups = signals.mock.calls.filter(([target]) => target < 0);
    expect(toGroups).toHaveLength(groupSignals);
    for (const [target, signal] of toGroups) expect([target < -1, signal]).toEqual([true, 'SIGTERM']);
    await closed;
  });

  it('ends nothing where the shell could not even start', async () => {
    const child = startBrain('node', ['--version'], { cwd: join(sandbox.work, 'no-such-folder'), env: process.env });
    const failed = await new Promise<Error>((resolve) => child.on('error', resolve));
    expect(failed.message).toMatch(/ENOENT/);
    vi.mocked(execFile).mockClear();
    const signals = vi.spyOn(process, 'kill');
    onTestFinished(() => signals.mockRestore());
    child.kill();
    expect(vi.mocked(execFile).mock.calls).toEqual([]);
    expect(signals).not.toHaveBeenCalled();
  });

  it('builds the page from what the webview gives', () => {
    const webview = new FakeWebview();
    const html = chatPage(webview, Uri.file('/ext'), Uri.joinPath, 'N0NCE');
    expect(html).toContain("script-src 'nonce-N0NCE' vscode-resource:");
    expect(html).toContain('data-logo="vscode-webview:');
  });
});

export type { FakeEditor };
