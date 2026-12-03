import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { InputStreamError } from '../src/headless.js';
import { InputStream, readStreamLine, RemoteControl } from '../src/remote.js';
import { Terminal, type RemoteQuestions } from '../src/terminal.js';

/** The control lines of the JSON stream (remote.ts) and the terminal that puts its questions there. */

describe('readStreamLine', () => {
  it('sorts the lines by what they are', () => {
    expect(readStreamLine('{"type":"control_request","request_id":"1","request":{"subtype":"interrupt"}}')).toEqual({ kind: 'request', id: '1', request: { subtype: 'interrupt' } });
    expect(readStreamLine('{"type":"control_response","response":{"subtype":"success","request_id":"b-1","response":{"picked":[0]}}}')).toEqual({ kind: 'response', id: 'b-1', answer: { picked: [0] } });
    expect(readStreamLine('{"type":"control_response","response":{"subtype":"success","request_id":"b-2","response":"odd"}}')).toEqual({ kind: 'response', id: 'b-2', answer: undefined });
    expect(readStreamLine('{"type":"control_response","response":{"subtype":"error","request_id":"b-3","error":"no"}}')).toEqual({ kind: 'response', id: 'b-3', answer: undefined });
    expect(readStreamLine('{"type":"user","message":{"role":"user","content":"hi"}}')).toEqual({ kind: 'message', message: { text: 'hi', images: [] } });
    expect(readStreamLine('plain words')).toEqual({ kind: 'message', message: { text: 'plain words', images: [] } });
  });

  it('leaves out control lines that miss their parts, and what is empty', () => {
    expect(readStreamLine('{"type":"control_request","request":{}}')).toBeUndefined();
    expect(readStreamLine('{"type":"control_request","request_id":"1","request":"x"}')).toBeUndefined();
    expect(readStreamLine('{"type":"control_response"}')).toBeUndefined();
    expect(readStreamLine('   ')).toBeUndefined();
  });

  it('says so of a line that is not JSON', () => {
    expect(() => readStreamLine('{ broken')).toThrow(InputStreamError);
  });
});

describe('RemoteControl', () => {
  const setup = () => {
    const sent: Array<Record<string, unknown>> = [];
    const remote = new RemoteControl((line) => sent.push(line));
    const lastId = () => String(sent.at(-1)!.request_id);
    return { sent, remote, lastId };
  };

  it('gives back the indexes picked that exist; one at most for a single choice', async () => {
    const { remote, lastId } = setup();
    const choices = [{ label: 'a' }, { label: 'b' }];
    const single = remote.choose('Which?', choices, { initial: 1, multi: false, context: '' });
    remote.answered(lastId(), { picked: [1, 0] });
    expect(await single).toEqual([1]);
    const none = remote.choose('Which?', choices, { initial: 0, multi: false, context: '' });
    remote.answered(lastId(), { picked: [5] });
    expect(await none).toBeNull();
    const several = remote.choose('Which?', choices, { initial: 0, multi: true, context: '' });
    remote.answered(lastId(), { picked: [0, 1.5, -1, 1] });
    expect(await several).toEqual([0, 1]);
    const nothing = remote.choose('Which?', choices, { initial: 0, multi: true, context: '' });
    remote.answered(lastId(), { picked: [] });
    expect(await nothing).toEqual([]);
  });

  it('gives back the text answered, and null for anything else', async () => {
    const { remote, lastId, sent } = setup();
    const asked = remote.question('Name?', '');
    expect(sent.at(-1)).toEqual({ type: 'control_request', request_id: 'brain-1', request: { subtype: 'brain_question', prompt: 'Name?', context: '' } });
    remote.answered(lastId(), { answer: 'Ada' });
    expect(await asked).toBe('Ada');
    const odd = remote.question('Name?', '');
    remote.answered(lastId(), { answer: 3 });
    expect(await odd).toBeNull();
  });

  it('withdraws what waits, and drops answers nobody waits for', async () => {
    const { remote, sent } = setup();
    expect(remote.cancel()).toBe(false);
    const asked = remote.question('Name?', '');
    expect(remote.cancel()).toBe(true);
    expect(await asked).toBeNull();
    expect(sent.at(-1)).toEqual({ type: 'control_cancel_request', request_id: 'brain-1' });
    remote.answered('brain-1', { answer: 'late' });
    remote.answered('unknown', undefined);
  });
});

describe('InputStream', () => {
  const lines = async (input: PassThrough, ...text: string[]) => {
    for (const line of text) input.write(`${line}\n`);
    await new Promise((resolve) => setImmediate(resolve));
  };

  it('keeps requests until someone handles them, and hands answers on at once', async () => {
    const input = new PassThrough();
    const answers: string[] = [];
    let ends = 0;
    const stream = new InputStream(input, { answer: (id) => answers.push(id), ended: () => ends++ });
    await lines(input, '{"type":"control_request","request_id":"early","request":{"subtype":"interrupt"}}', '{"type":"control_response","response":{"subtype":"success","request_id":"q","response":{}}}');
    expect(answers).toEqual(['q']);
    const handled: string[] = [];
    stream.handleRequests((id) => handled.push(id));
    expect(handled).toEqual(['early']);
    await lines(input, '{"type":"control_request","request_id":"later","request":{"subtype":"interrupt"}}', '', 'hello');
    expect(handled).toEqual(['early', 'later']);
    expect(await stream.next()).toEqual({ text: 'hello', images: [] });
    input.end();
    expect(await stream.next()).toBeUndefined();
    expect(ends).toBe(1);
  });

  it('gives the messages before a broken line, then the problem; what comes after is not read', async () => {
    const input = new PassThrough();
    let ends = 0;
    const stream = new InputStream(input, { answer: () => undefined, ended: () => ends++ });
    const waiting = stream.next();
    await lines(input, 'first', '{ broken', 'never');
    expect(await waiting).toEqual({ text: 'first', images: [] });
    await expect(stream.next()).rejects.toThrow(InputStreamError);
    // Said once, though the stream closes after the broken line as well.
    input.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(ends).toBe(1);
  });

  it('tells when the program closed the stream, also to those who ask once it has, and not for a broken line', async () => {
    const input = new PassThrough();
    const stream = new InputStream(input, { answer: () => undefined, ended: () => undefined });
    const closed: string[] = [];
    stream.whenClosed(() => closed.push('early'));
    await lines(input, '{ broken');
    expect(closed).toEqual([]);
    input.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toEqual(['early']);
    stream.whenClosed(() => closed.push('late'));
    expect(closed).toEqual(['early', 'late']);
  });
});

describe('a terminal with a remote end', () => {
  /** A terminal without a TTY whose questions go to `remote`. */
  const remoteTerminal = (remote: RemoteQuestions) => {
    const io = new PassThrough();
    const term = new Terminal({ stdin: io, stdout: io, stderr: io, env: {} } as unknown as ConstructorParameters<typeof Terminal>[0]);
    expect(term.interactive).toBe(false);
    term.remote = remote;
    return term;
  };

  it('can ask, and asks there: choices by their values, plain questions, withdrawal', async () => {
    const asked: unknown[] = [];
    const term = remoteTerminal({
      choose: async (title, choices, options) => {
        asked.push({ title, choices, options });
        return options.multi ? [1, 9] : [0];
      },
      question: async (prompt, context) => `answer to ${prompt} after ${context}`,
      cancel: () => true,
    });
    expect(term.interactive).toBe(true);
    term.log('\x1b[1m• Run\x1b[22m npm test');
    expect(await term.select('One?', [{ label: 'yes', hint: 'sure', value: true }, { label: 'no', value: false }], 1)).toBe(true);
    expect(await term.multiSelect('Some?', [{ label: 'a', value: 'A' }, { label: 'b', value: 'B' }])).toEqual(['B']);
    term.log('the plan');
    expect(await term.question('  Your answer: ')).toBe('answer to Your answer: after the plan');
    expect(term.cancelQuestion()).toBe(true);
    expect(asked).toEqual([
      { title: 'One?', choices: [{ label: 'yes', hint: 'sure' }, { label: 'no' }], options: { initial: 1, multi: false, context: '• Run npm test' } },
      { title: 'Some?', choices: [{ label: 'a' }, { label: 'b' }], options: { initial: 0, multi: true, context: '' } },
    ]);
  });

  it('sends at most the last lines logged before a question', async () => {
    const contexts: string[] = [];
    const term = remoteTerminal({ choose: async (_title, _choices, options) => (contexts.push(options.context), [0]), question: async () => null, cancel: () => false });
    for (let i = 1; i <= 70; i++) term.log(`line ${i}`);
    await term.select('Go?', [{ label: 'yes', value: 1 }]);
    expect(contexts[0]!.split('\n')).toHaveLength(60);
    expect(contexts[0]).toMatch(/^line 11\n[\s\S]*line 70$/);
  });

  it('takes no answer as none', async () => {
    const term = remoteTerminal({ choose: async () => null, question: async () => null, cancel: () => false });
    expect(await term.select('One?', [{ label: 'yes', value: 1 }])).toBeNull();
    expect(await term.multiSelect('Some?', [{ label: 'a', value: 1 }])).toBeNull();
    expect(term.cancelQuestion()).toBe(false);
  });
});
