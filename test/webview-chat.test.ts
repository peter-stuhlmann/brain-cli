// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { FromView, ToView } from '../vscode-extension/src/protocol.js';
import { ago, Chat, startChat } from '../vscode-extension/src/webview/chat.js';
import { toolDetail, toolInput } from '../vscode-extension/src/webview/tools.js';

/** The page of the chat window, in a stand-in for the browser: what it shows of brain's stream, and what it asks of the extension. */

let posted: FromView[];
let chat: Chat;

beforeEach(() => {
  document.body.replaceChildren();
  document.body.dataset.logo = 'logo.svg';
  posted = [];
  chat = startChat(window, { postMessage: (message) => posted.push(message) });
});

afterEach(() => {
  vi.useRealTimers();
});

const line = (value: Record<string, unknown>) => chat.receive({ type: 'line', line: value });
const say = (message: ToView) => chat.receive(message);
const $ = (selector: string) => document.querySelector(selector) as HTMLElement;
const $$ = (selector: string) => [...document.querySelectorAll(selector)] as HTMLElement[];
const texts = (selector: string) => $$(selector).map((element) => element.textContent);
const key = (target: HTMLElement, name: string, options: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event;
};
const type = (value: string) => {
  chat.input.value = value;
  chat.input.setSelectionRange(value.length, value.length);
  chat.input.dispatchEvent(new Event('input'));
};
const assistant = (...content: unknown[]) => line({ type: 'assistant', message: { content } });
const results = (...content: unknown[]) => line({ type: 'user', message: { content } });

describe('helpers', () => {
  it('says how long ago something was', () => {
    const now = Date.parse('2026-11-28T12:00:00Z');
    expect(ago('2026-11-28T11:59:50Z', now)).toBe('just now');
    expect(ago('not a date', now)).toBe('just now');
    expect(ago('2026-11-28T11:15:00Z', now)).toBe('45 min ago');
    expect(ago('2026-11-28T07:00:00Z', now)).toBe('5 h ago');
    expect(ago('2026-11-27T10:00:00Z', now)).toBe('yesterday');
    expect(ago('2026-11-20T12:00:00Z', now)).toBe('8 days ago');
  });

  it('picks what a tool card says about a call', () => {
    expect(toolDetail('x')).toBe('');
    expect(toolDetail({ path: 'a.ts', command: 'ls' })).toBe('ls');
    expect(toolDetail({ path: '', other: 3, note: 'first text' })).toBe('first text');
    expect(toolDetail({ count: 3 })).toBe('');
  });

  it('shows a change as lines removed and added, a command as typed, anything else as JSON', () => {
    expect(toolInput('edit_file', { old_string: 'a\nb', new_string: 'c' })).toEqual({ text: '- a\n- b\n+ c', diff: true });
    expect(toolInput('notebook_edit', { old_text: 'x', new_text: 'y' })).toEqual({ text: '- x\n+ y', diff: true });
    expect(toolInput('shell', { command: 'npm test' })).toEqual({ text: '$ npm test', diff: false });
    expect(toolInput('shell', { script: 1 })).toEqual({ text: '{\n  "script": 1\n}', diff: false });
    expect(toolInput('grep', 'odd')).toEqual({ text: '"odd"', diff: false });
  });
});

describe('the page', () => {
  it('says it is ready, and shows the empty state with the logo', () => {
    expect(posted).toEqual([{ type: 'ready' }]);
    expect(($('.empty .logo') as HTMLImageElement).getAttribute('src')).toBe('logo.svg');
    expect($('.empty h1').textContent).toBe('What should brain do?');
    expect(chat.stopButton.hidden).toBe(true);
  });

  it('does without a logo when the page names none', () => {
    document.body.replaceChildren();
    delete document.body.dataset.logo;
    startChat(window, { postMessage: () => undefined });
    expect(($('.empty .logo') as HTMLImageElement).getAttribute('src')).toBe('');
  });

  it('hears the extension through the window', () => {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'selection', label: 'app.ts:3' } }));
    expect(chat.selection.hidden).toBe(false);
    expect(chat.selection.textContent).toBe('app.ts:3');
    say({ type: 'selection', label: undefined });
    expect(chat.selection.hidden).toBe(true);
  });

  it('asks for the history, a new chat and the terminal from its bar', () => {
    for (const button of $$('.bar button')) button.click();
    expect(posted.slice(1)).toEqual([{ type: 'history' }, { type: 'newChat' }, { type: 'openTerminal' }]);
  });
});

describe('the stream', () => {
  it('takes the model, the mode and the skills from the first line', () => {
    line({ type: 'system', subtype: 'init', model: 'big-model', permissionMode: 'plan', slash_commands: ['review', 'deploy'] });
    expect(chat.modelButton.textContent).toBe('big-model');
    expect(chat.modeButton.textContent).toBe('Plan mode');
    expect(chat.modeButton.dataset.mode).toBe('plan');
    // It asks what the session offers, for the buttons.
    expect(posted.at(-1)).toEqual({ type: 'status' });
    line({ type: 'system', subtype: 'init' });
    expect(chat.modeButton.textContent).toBe('Ask before edits');
    // A system line of another kind shows nothing.
    line({ type: 'system', subtype: 'status' });
    expect($('.empty')).not.toBeNull();
  });

  it('shows an answer as it arrives, and then as it is', () => {
    vi.useFakeTimers();
    line({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'Hmm' } } });
    line({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: '…' } } });
    // The pieces that come together are drawn together, a moment later.
    expect($('.thinking .body').textContent).toBe('');
    vi.advanceTimersByTime(50);
    expect($('.thinking .body').textContent).toBe('Hmm…');
    line({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Hel' } } });
    line({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'lo **you**' } } });
    vi.advanceTimersByTime(50);
    expect($('.message.assistant').innerHTML).toBe('<p>Hello <strong>you</strong></p>');
    assistant({ type: 'thinking', thinking: 'Hmm… done' }, { type: 'text', text: 'Hello *there*' });
    // The whole message takes the place of what streamed of it.
    expect(texts('.thinking .body')).toEqual(['Hmm… done']);
    expect($$('.message.assistant')).toHaveLength(1);
    expect($('.message.assistant').innerHTML).toBe('<p>Hello <em>there</em></p>');
    // Events that are no piece of text or thinking, such as where a block ends, add nothing.
    line({ type: 'stream_event' });
    line({ type: 'stream_event', event: { type: 'content_block_stop' } });
    line({ type: 'stream_event', event: { delta: 'odd' } });
    line({ type: 'stream_event', event: { delta: { type: 'input_json_delta', partial_json: '{' } } });
    expect($$('.message.assistant, .thinking')).toHaveLength(2);
  });

  it('puts each block of a message where it streamed, when thinking and text take turns', () => {
    const delta = (value: Record<string, unknown>) => line({ type: 'stream_event', event: { delta: value } });
    delta({ type: 'thinking_delta', thinking: 'first thought' });
    delta({ type: 'text_delta', text: 'first part' });
    delta({ type: 'thinking_delta', thinking: 'second thought' });
    delta({ type: 'text_delta', text: 'second part' });
    assistant({ type: 'thinking', thinking: 'First thought.' }, { type: 'text', text: 'First part.' }, { type: 'thinking', thinking: 'Second thought.' }, { type: 'text', text: 'Second part.' });
    expect([...chat.log.children].map((element) => element.textContent)).toEqual(['ThinkingFirst thought.', 'First part.', 'ThinkingSecond thought.', 'Second part.']);
  });

  it('draws a long answer that streams in tiny pieces a few times, not once per piece', () => {
    vi.useFakeTimers();
    // How often the answer is drawn: each time its markup is set anew.
    const drawn = vi.spyOn(Element.prototype, 'innerHTML', 'set');
    onTestFinished(() => drawn.mockRestore());
    line({ type: 'stream_event', event: { delta: { type: 'text_delta', text: '' } } });
    const block = $('.message.assistant');
    // 30,000 characters in pieces of four, and the time it takes them to come.
    for (let i = 0; i < 30_000 / 4; i++) {
      line({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'abcd' } } });
      if (i % 1000 === 999) vi.advanceTimersByTime(50);
    }
    vi.advanceTimersByTime(50);
    expect(drawn.mock.contexts.filter((element) => element === block)).toHaveLength(8);
    expect(block.textContent).toHaveLength(30_000);
  });

  it('draws what streamed so far when the turn ends or a tool is called before the whole message came', () => {
    vi.useFakeTimers();
    line({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Let me look' } } });
    assistant({ type: 'tool_use', id: 't0', name: 'read_file', input: { path: 'a.ts' } });
    expect(texts('.message.assistant')).toEqual(['Let me look']);
    line({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Half an ans' } } });
    line({ type: 'result', subtype: 'error_during_execution', interrupted: true });
    expect(texts('.message.assistant')).toEqual(['Let me look', 'Half an ans']);
    // No draw is left waiting for a block that is over.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows tool calls as cards, with what they did once their results come', () => {
    assistant({ type: 'tool_use', id: 't1', name: 'shell', input: { command: 'npm test' } }, { type: 'tool_use', id: 't2', name: 'edit_file', input: { path: 'a.ts', old_string: 'a', new_string: 'b' } }, { type: 'tool_use', id: 't3', name: 'mcp__x__y', input: {} });
    results({ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'tool_result', tool_use_id: 't2', content: 'x'.repeat(10_005), is_error: true }, { type: 'tool_result', tool_use_id: 'none', content: 'lost' }, { type: 'image' });
    results({ type: 'tool_result', tool_use_id: 't3', content: '' });

    expect(texts('.tool .name')).toEqual(['Run', 'Edit', 'mcp__x__y']);
    expect(texts('.tool .detail')).toEqual(['npm test', 'a.ts', '']);
    expect($$('.tool').map((card) => card.className)).toEqual(['tool done', 'tool failed', 'tool done']);
    expect($$('.tool pre.input')[1]!.className).toBe('input diff');
    expect(texts('.tool pre.output')).toEqual(['ok', `${'x'.repeat(10_000)}\n… (5 more characters)`]);
  });

  it('leaves out what sub-agents do, kinds of lines it does not know, and messages without content', () => {
    line({ type: 'assistant', parent_tool_use_id: 'task-1', message: { content: [{ type: 'text', text: 'inner' }] } });
    line({ type: 'assistant', message: 'odd' });
    line({ type: 'telemetry' });
    line({ type: 'user', message: { content: [{ type: 'text', text: 'echo' }] } });
    expect($('.empty')).not.toBeNull();
  });

  it('shows an earlier conversation and where the new part starts, and notes a summary', () => {
    line({
      type: 'system',
      subtype: 'history',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'first question' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'first answer' }, { type: 'tool_use', id: 'h1', name: 'read_file', input: { path: 'a.ts' } }] },
        { role: 'tool', content: [{ type: 'tool_result', tool_use_id: 'h1', content: 'file' }] },
        'odd',
      ],
    });
    line({ type: 'system', subtype: 'compact_boundary' });
    expect(texts('.message.user')).toEqual(['first question']);
    expect(texts('.message.assistant')).toEqual(['first answer']);
    expect($('.tool').className).toBe('tool done');
    expect(texts('.note')).toEqual(['The conversation goes on from here.', 'The conversation so far was summarized, to make room.']);
  });

  it('ends a turn with its time, tokens and cost, and marks calls that never ended', () => {
    chat.input.value = 'go';
    chat.submit();
    assistant({ type: 'tool_use', id: 'r1', name: 'shell', input: { command: 'sleep 9' } });
    line({ type: 'result', subtype: 'success', duration_ms: 1234, usage: { input_tokens: 1000, output_tokens: 234 }, total_cost_usd: 0.004 });
    line({ type: 'result', subtype: 'success', usage: 'odd', total_cost_usd: 1.5 });
    line({ type: 'result', subtype: 'success' });
    expect($('.tool').className).toBe('tool failed');
    expect(texts('.meta')).toEqual(['1.2 s · 1,234 tokens · $0.0040', '0.0 s · 0 tokens · $1.50', '0.0 s · 0 tokens']);
  });

  it('says why a turn did not succeed', () => {
    line({ type: 'result', subtype: 'error_max_turns' });
    line({ type: 'result', subtype: 'error_during_execution', errors: ['The model said no.', 'And again.'] });
    line({ type: 'result', subtype: 'error_during_execution' });
    expect(texts('.note.error')).toEqual(['brain stopped: it took as many steps as one message may take.', 'The model said no.\nAnd again.', expect.stringContaining('Something went wrong')]);
  });

  it('shows the work going on while messages wait for their results, and stops it on request', () => {
    chat.input.value = 'one';
    chat.submit();
    chat.input.value = 'two';
    chat.submit();
    expect(chat.stopButton.hidden).toBe(false);
    expect($('.log').lastElementChild).toBe(chat.working);
    assistant({ type: 'text', text: 'working on it' });
    expect($('.log').lastElementChild).toBe(chat.working);
    chat.stopButton.click();
    expect(posted.at(-1)).toEqual({ type: 'interrupt' });
    line({ type: 'result', subtype: 'error_during_execution' });
    expect(texts('.note')).toEqual(['Stopped.']);
    expect(chat.stopButton.hidden).toBe(false);
    // Esc stopped the message brain worked on; the one after it ran, and its failure is told as one.
    line({ type: 'result', subtype: 'error_max_turns' });
    expect(texts('.note')).toEqual(['Stopped.', 'brain stopped: it took as many steps as one message may take.']);
    expect(chat.stopButton.hidden).toBe(true);
    expect(chat.working.isConnected).toBe(false);
  });

  it('tells a stop from a failure as brain marks it, also when the Esc came as one message ended and stopped the next', () => {
    for (const text of ['one', 'two', 'three']) {
      chat.input.value = text;
      chat.submit();
    }
    chat.stopButton.click();
    // The first message was done before the stop reached brain; the second one it stopped.
    line({ type: 'result', subtype: 'success', interrupted: false });
    line({ type: 'result', subtype: 'error_during_execution', interrupted: true });
    // A failure after a stop is a failure, as brain says.
    chat.stopButton.click();
    line({ type: 'result', subtype: 'error_during_execution', interrupted: false, errors: ['The model said no.'] });
    expect(texts('.note')).toEqual(['Stopped.', 'The model said no.']);
  });

  it('shows the work a page that loaded again was told brain is doing', () => {
    say({ type: 'busy', count: 2 });
    expect(chat.stopButton.hidden).toBe(false);
    expect(chat.working.isConnected).toBe(true);
    line({ type: 'result', subtype: 'success' });
    line({ type: 'result', subtype: 'success' });
    expect(chat.stopButton.hidden).toBe(true);
    say({ type: 'busy', count: 0 });
    expect(chat.working.isConnected).toBe(false);
  });

  it('starts empty again when brain starts again', () => {
    chat.input.value = 'one';
    chat.submit();
    assistant({ type: 'tool_use', id: 'x', name: 'shell', input: {} });
    say({ type: 'started', resumed: false, keep: false });
    expect($('.empty')).not.toBeNull();
    expect($$('.message, .tool')).toHaveLength(0);
    expect(chat.stopButton.hidden).toBe(true);
    results({ type: 'tool_result', tool_use_id: 'x', content: 'late' });
    expect($$('.tool')).toHaveLength(0);
  });

  it('keeps the view where the user scrolled to', () => {
    Object.defineProperty(chat.log, 'scrollHeight', { value: 1000, configurable: true });
    chat.log.dispatchEvent(new Event('scroll'));
    assistant({ type: 'text', text: 'more' });
    expect(chat.log.scrollTop).toBe(0);
    // A message sent follows the output again.
    chat.input.value = 'mine';
    chat.submit();
    Object.defineProperty(chat.log, 'scrollHeight', { value: 2000, configurable: true });
    assistant({ type: 'text', text: 'again' });
    expect(chat.log.scrollTop).toBe(2000);
  });
});

describe('when brain ends', () => {
  it('keeps what it shows when brain goes on with the conversation after a new message', () => {
    say({ type: 'exited', code: 1, problem: '' });
    chat.input.value = 'and now?';
    chat.submit();
    say({ type: 'started', resumed: true, keep: true });
    expect(texts('.message.user')).toEqual(['and now?']);
    expect(chat.stopButton.hidden).toBe(false);
  });

  it('says so, with what brain said, withdraws its questions and offers to start again', () => {
    chat.input.value = 'x';
    chat.submit();
    line({ type: 'control_request', request_id: 'brain-1', request: { subtype: 'brain_question', prompt: 'Name?' } });
    say({ type: 'exited', code: 1, problem: 'The API key was refused.' });
    expect($('.note.error').firstChild!.textContent).toBe('brain stopped:');
    expect($('.note.error pre').textContent).toBe('The API key was refused.');
    expect($('.question .said').textContent).toBe('(no longer asked)');
    expect(chat.stopButton.hidden).toBe(true);
    ($('.note.error button') as HTMLButtonElement).click();
    expect(posted.at(-1)).toEqual({ type: 'restart' });
  });

  it('offers to start again only for the brain that ended: once another runs, an old button does nothing', () => {
    say({ type: 'exited', code: 1, problem: '' });
    chat.input.value = 'on we go';
    chat.submit();
    say({ type: 'started', resumed: true, keep: true });
    const old = $('.note.error button') as HTMLButtonElement;
    expect(old.disabled).toBe(true);
    old.click();
    expect(posted.filter((message) => message.type === 'restart')).toEqual([]);
    // The next end offers it again.
    say({ type: 'exited', code: 1, problem: '' });
    ($$('.note.error button')[1] as HTMLButtonElement).click();
    expect(posted.at(-1)).toEqual({ type: 'restart' });
  });

  it('says less when there is less to say', () => {
    say({ type: 'exited', code: null, problem: '' });
    say({ type: 'exited', code: 0, problem: 'ignored' });
    expect($$('.note').map((note) => note.firstChild!.textContent)).toEqual(['brain stopped.', 'brain has ended.']);
    expect($$('.note pre')).toHaveLength(0);
    expect($$('.note.info')).toHaveLength(1);
  });
});

describe('questions', () => {
  const ask = (id: string, request: Record<string, unknown>) => line({ type: 'control_request', request_id: id, request });

  it('offers single choices as buttons, the first one or the initial one marked', () => {
    ask('brain-1', { subtype: 'brain_choose', title: 'Change this file?', context: '• Edit a.ts\n- old\n+ new', choices: [{ label: 'Yes' }, { label: 'Always', hint: 'this session' }, { label: 'No' }] });
    expect($('.question .title').textContent).toBe('Change this file?');
    expect($('.question pre.context').textContent).toBe('• Edit a.ts\n- old\n+ new');
    expect($$('.question button.choice').map((button) => button.className)).toEqual(['choice primary', 'choice', 'choice']);
    // The card has the keyboard, none of its buttons: a key meant for something else answers nothing.
    expect(document.activeElement).toBe($('.question'));
    key($('.question'), 'Enter');
    key($('.question'), ' ');
    expect(posted.filter((message) => message.type === 'answer')).toEqual([]);
    $$('.question button.choice')[1]!.click();
    expect(posted.at(-1)).toEqual({ type: 'answer', id: 'brain-1', response: { picked: [1] } });
    expect($('.question').className).toBe('question answered');
    expect($('.question .said').textContent).toBe('Always');

    ask('brain-2', { subtype: 'brain_choose', title: 'Which?', initial: 2, choices: [{ label: 'a' }, 'odd', { label: 'b' }, { label: 'c' }] });
    expect($$('.question')[1]!.querySelector('.primary')!.textContent).toBe('c');
    expect($$('.question')[1]!.querySelector('pre.context')).toBeNull();
  });

  it('offers several choices as boxes to tick', () => {
    ask('brain-3', { subtype: 'brain_choose', title: 'Which colours?', multi: true, choices: [{ label: 'red' }, { label: 'blue', hint: 'calm' }] });
    // Not a box to tick, which a space meant for something else would tick.
    expect(document.activeElement).toBe($('.question'));
    const boxes = $$('.question input[type=checkbox]') as HTMLInputElement[];
    boxes[1]!.checked = true;
    ($('.question button.primary') as HTMLButtonElement).click();
    expect(posted.at(-1)).toEqual({ type: 'answer', id: 'brain-3', response: { picked: [1] } });
    expect($('.question .said').textContent).toBe('blue');

    ask('brain-4', { subtype: 'brain_choose', title: 'Any?', multi: true, choices: [{ label: 'x' }] });
    ($$('.question')[1]!.querySelector('button.primary') as HTMLButtonElement).click();
    expect(posted.at(-1)).toEqual({ type: 'answer', id: 'brain-4', response: { picked: [] } });
    expect($$('.question .said')[1]!.textContent).toBe('(nothing chosen)');
  });

  it('asks for text, which Enter or the button sends, or which is skipped', () => {
    ask('brain-5', { subtype: 'brain_question', prompt: 'Your answer:' });
    const field = $('.question input.answer') as HTMLInputElement;
    field.value = 'SQLite';
    key(field, 'a');
    expect(posted).toHaveLength(1);
    key(field, 'Enter');
    expect(posted.at(-1)).toEqual({ type: 'answer', id: 'brain-5', response: { answer: 'SQLite' } });

    ask('brain-6', { subtype: 'brain_question' });
    expect($$('.question .title')[1]!.textContent).toBe('Your answer:');
    ($$('.question')[1]!.querySelector('button.primary') as HTMLButtonElement).click();
    expect(posted.at(-1)).toEqual({ type: 'answer', id: 'brain-6', response: { answer: '' } });
    expect($$('.question .said')[1]!.textContent).toBe('(no answer)');

    ask('brain-7', { subtype: 'brain_question', prompt: 'Skip me' });
    ($$('.question')[2]!.querySelectorAll('button')[1] as HTMLButtonElement).click();
    expect(posted.at(-1)).toEqual({ type: 'answer', id: 'brain-7', response: {} });
  });

  it('leaves the keyboard in the box while the user writes there, so that no key meant for it answers', () => {
    vi.useFakeTimers();
    const choices = [{ label: 'Yes' }, { label: 'No' }];
    chat.input.focus();
    // A draft in the box: the card waits for a click, and Enter goes on writing the message.
    type('and also');
    ask('brain-1', { subtype: 'brain_choose', title: 'Run rm -rf build?', choices });
    expect(document.activeElement).toBe(chat.input);
    // Sent just now, and the next key on its way: an empty box counts as written in for a moment.
    key(chat.input, 'Enter');
    expect(posted.filter((message) => message.type === 'answer')).toEqual([]);
    ask('brain-2', { subtype: 'brain_question', prompt: 'Why?' });
    expect(document.activeElement).toBe(chat.input);
    // Nothing typed for a while: the question takes the keyboard, the card itself, from where Tab picks.
    vi.advanceTimersByTime(1500);
    ask('brain-3', { subtype: 'brain_choose', title: 'Which?', initial: 1, choices });
    expect(document.activeElement).toBe($$('.question')[2]);
    // Elsewhere than in the box, it takes the keyboard at once: the field of a question to write in.
    ask('brain-4', { subtype: 'brain_question', prompt: 'Name?' });
    expect(document.activeElement).toBe($$('.question')[3]!.querySelector('input'));
  });

  it('marks a question brain withdrew, and ignores withdrawals it does not know', () => {
    line({ type: 'control_request', request_id: 'brain-8', request: 'odd' });
    line({ type: 'control_cancel_request', request_id: 'brain-8' });
    line({ type: 'control_cancel_request', request_id: 'brain-9' });
    expect($('.question .said').textContent).toBe('(no longer asked)');
  });
});

describe('the mode and the model', () => {
  it('goes to the next mode with the button and with Shift+Tab, and shows what brain set', () => {
    chat.modeButton.click();
    expect(posted.at(-1)).toEqual({ type: 'setMode', mode: 'acceptEdits' });
    say({ type: 'control', subtype: 'set_permission_mode', ok: true, value: { mode: 'acceptEdits' } });
    expect(chat.modeButton.textContent).toBe('Edit automatically');
    key(chat.input, 'Tab', { shiftKey: true });
    expect(posted.at(-1)).toEqual({ type: 'setMode', mode: 'plan' });
    say({ type: 'control', subtype: 'set_permission_mode', ok: true, value: { mode: 'bypassPermissions' } });
    expect(chat.modeButton.textContent).toBe('Allow everything');
    chat.modeButton.click();
    expect(posted.at(-1)).toEqual({ type: 'setMode', mode: 'default' });
    say({ type: 'control', subtype: 'set_permission_mode', ok: true, value: { mode: 'odd' } });
    expect(chat.modeButton.textContent).toBe('odd');
    key(chat.input, 'Tab');
    expect(posted.at(-1)).toEqual({ type: 'setMode', mode: 'default' });
  });

  it('changes the mode with Shift+Tab also while a list is open, and picks nothing from it', () => {
    line({ type: 'system', subtype: 'init', slash_commands: ['review'] });
    type('/');
    expect(chat.popup.element.hidden).toBe(false);
    key(chat.input, 'Tab', { shiftKey: true });
    expect(posted.at(-1)).toEqual({ type: 'setMode', mode: 'acceptEdits' });
    expect(chat.input.value).toBe('/');
    // Tab alone picks.
    key(chat.input, 'Tab');
    expect(chat.input.value).toBe('/review ');
  });

  it('lists the models to pick one, and says what went wrong', () => {
    chat.modelButton.click();
    expect(posted.at(-1)).toEqual({ type: 'listModels' });
    say({ type: 'control', subtype: 'brain_models', ok: true, value: { models: ['a', 'b'], current: 'b' } });
    // Without the efforts of brain (an older one) the models stand alone, and the one in use is ticked.
    expect($$('.popup .section')).toHaveLength(0);
    expect($$('.popup .item .hint').map((hint) => hint.querySelector('svg') !== null)).toEqual([false, true]);
    $$('.popup .item')[0]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(posted.at(-1)).toEqual({ type: 'setModel', model: 'a' });
    expect(chat.popup.element.hidden).toBe(true);
    say({ type: 'control', subtype: 'set_model', ok: true, value: { model: 'a' } });
    expect(chat.modelButton.textContent).toBe('a');
    say({ type: 'control', subtype: 'set_model', ok: false, value: {}, error: 'No such model.' });
    say({ type: 'control', subtype: 'set_model', ok: false, value: {} });
    say({ type: 'control', subtype: 'brain_models', ok: true, value: {} });
    expect(texts('.note.error')).toEqual(['No such model.', 'brain could not do that.']);
    expect(chat.popup.element.hidden).toBe(true);
  });

  it('lists earlier conversations to go on with, or says there are none', () => {
    say({ type: 'history', sessions: [] });
    expect($('.note').textContent).toBe('There are no earlier conversations in this folder.');
    say({ type: 'history', sessions: [{ id: 's1', title: 'Fix the tests', updated: new Date().toISOString() }] });
    expect(texts('.popup .item')).toEqual(['Fix the testsjust now']);
    key(chat.input, 'Enter');
    expect(posted.at(-1)).toEqual({ type: 'resume', id: 's1' });
  });
});

describe('writing', () => {
  it('sends with Enter, keeps Shift+Enter for a new line, and sends nothing empty', () => {
    chat.input.value = '  ';
    key(chat.input, 'Enter');
    chat.input.value = 'line one';
    key(chat.input, 'Enter', { shiftKey: true });
    key(chat.input, 'Enter', { isComposing: true });
    expect(posted).toHaveLength(1);
    key(chat.input, 'Enter');
    expect(posted.at(-1)).toEqual({ type: 'send', text: 'line one', images: [] });
    expect(texts('.message.user')).toEqual(['line one']);
    expect(chat.input.value).toBe('');
    chat.sendButton.click();
    expect(posted).toHaveLength(2);
  });

  it('stops with Esc while brain works, and not otherwise', () => {
    key(chat.input, 'Escape');
    expect(posted).toHaveLength(1);
    chat.input.value = 'go';
    chat.submit();
    key(chat.input, 'Escape');
    expect(posted.at(-1)).toEqual({ type: 'interrupt' });
  });

  it('offers files for "@", and puts the one picked in place of what was typed', async () => {
    vi.useFakeTimers();
    type('look at @ch');
    vi.advanceTimersByTime(200);
    expect(posted.at(-1)).toEqual({ type: 'findFiles', query: 'ch' });
    say({ type: 'files', query: 'other', files: ['x'] });
    expect(chat.popup.element.hidden).toBe(true);
    say({ type: 'files', query: 'ch', files: ['chat.ts', 'my chat.ts'] });
    expect(texts('.popup .label')).toEqual(['chat.ts', 'my chat.ts']);
    key(chat.input, 'ArrowDown');
    key(chat.input, 'ArrowDown');
    key(chat.input, 'ArrowUp');
    $$('.popup .item')[1]!.dispatchEvent(new MouseEvent('mousemove'));
    expect($$('.popup .item').map((item) => item.classList.contains('chosen'))).toEqual([false, true]);
    key(chat.input, 'Tab');
    expect(chat.input.value).toBe('look at @"my chat.ts" ');

    type('and @ch');
    say({ type: 'files', query: 'ch', files: ['chat.ts'] });
    key(chat.input, 'Enter');
    expect(chat.input.value).toBe('and @chat.ts ');
    type('and @zz');
    say({ type: 'files', query: 'zz', files: [] });
    expect(chat.popup.element.hidden).toBe(true);
  });

  it('offers the skills for "/" at the start', () => {
    line({ type: 'system', subtype: 'init', slash_commands: ['review', 'release'] });
    type('/re');
    expect(texts('.popup .label')).toEqual(['/review', '/release']);
    key(chat.input, 'x');
    key(chat.input, 'Escape');
    expect(chat.popup.element.hidden).toBe(true);
    type('/rel');
    key(chat.input, 'Enter');
    expect(chat.input.value).toBe('/release ');
    type('/nothing');
    expect(chat.popup.element.hidden).toBe(true);
    type('/re');
    type('plain words');
    expect(chat.popup.element.hidden).toBe(true);
  });

  it('closes the popup on a click elsewhere, not on one inside it', () => {
    say({ type: 'history', sessions: [{ id: 's1', title: 'One', updated: '' }] });
    chat.popup.element.firstElementChild!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(posted.at(-1)).toEqual({ type: 'resume', id: 's1' });
    say({ type: 'history', sessions: [{ id: 's1', title: 'One', updated: '' }] });
    chat.popup.element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(chat.popup.element.hidden).toBe(false);
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(chat.popup.element.hidden).toBe(true);
  });

  it('takes pasted images along with the next message, and lets them be removed', async () => {
    const paste = (items: unknown) => {
      const event = new Event('paste', { cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: items === undefined ? null : { items } });
      chat.input.dispatchEvent(event);
      return event;
    };
    const png = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    expect(paste(undefined).defaultPrevented).toBe(false);
    expect(paste([{ kind: 'string', type: 'text/plain' }, { kind: 'file', type: 'text/plain' }]).defaultPrevented).toBe(false);
    expect(paste([{ kind: 'file', type: 'image/png', getAsFile: () => png }]).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect($$('.images .image')).toHaveLength(1));

    chat.attach('not a data address');
    chat.attach('data:image/gif;base64,R0lG');
    expect($$('.images .image')).toHaveLength(2);
    ($$('.images .remove')[1] as HTMLButtonElement).click();
    expect($$('.images .image')).toHaveLength(1);
    chat.submit();
    expect(posted.at(-1)).toEqual({ type: 'send', text: '', images: [{ mediaType: 'image/png', data: 'iVBORw==' }] });
    expect($('.message.user .attached').textContent).toBe('1 image');
    expect($$('.images .image')).toHaveLength(0);
    chat.attach('data:image/png;base64,AA');
    chat.attach('data:image/png;base64,BB');
    chat.input.value = 'two';
    chat.submit();
    expect($$('.message.user .attached')[1]!.textContent).toBe('2 images');
  });
});

describe('the buttons of the box', () => {
  const status = (value: Record<string, unknown>) => say({ type: 'control', subtype: 'brain_status', ok: true, value });
  const offered = { model: 'm', effort: 'auto', efforts: ['auto', 'low', 'high', 'xhigh'], images: true, voice: true, web: 'on' };
  const pick = (index: number) => $$('.popup .item')[index]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));

  it('shows the model with its effort, and offers the efforts under the models', () => {
    status(offered);
    expect(chat.modelButton.textContent).toBe('m');
    say({ type: 'control', subtype: 'set_effort', ok: true, value: { ...offered, effort: 'xhigh' } });
    expect($('.pill.model .effort').textContent).toBe('Extra high');
    chat.modelButton.click();
    say({ type: 'control', subtype: 'brain_models', ok: true, value: { models: ['m', 'n'], current: 'm' } });
    expect(texts('.popup .section')).toEqual(['Model', 'Effort']);
    expect(texts('.popup .item .label')).toEqual(['m', 'n', 'Auto', 'Low', 'High', 'Extra high']);
    expect($$('.popup .item').map((item) => item.querySelector('.hint svg') !== null)).toEqual([true, false, false, false, false, true]);
    pick(4);
    expect(posted.at(-1)).toEqual({ type: 'setEffort', effort: 'high' });
    say({ type: 'control', subtype: 'set_web', ok: true, value: { ...offered, model: '', effort: '' } });
    // A status without a model keeps the one shown; "auto" shows no effort.
    expect(chat.modelButton.textContent).toBe('m');
  });

  it('says nothing when brain is too old to tell what it offers', () => {
    say({ type: 'control', subtype: 'brain_status', ok: false, value: {}, error: 'Unknown control request "brain_status".' });
    expect($$('.note')).toHaveLength(0);
    expect(chat.microphone.button.hidden).toBe(true);
  });

  it('"+" uploads files, adds context, and switches the web on and off where the session has it', () => {
    chat.plusButton.click();
    expect(texts('.popup .item .label')).toEqual(['Upload from computer', 'Add context']);
    pick(0);
    expect(posted.at(-1)).toEqual({ type: 'pickFiles' });

    status(offered);
    chat.plusButton.click();
    expect(texts('.popup .item .label')).toEqual(['Upload from computer', 'Add context', 'Browse the web']);
    expect($$('.popup .item')[2]!.querySelector('.hint svg')).not.toBeNull();
    pick(2);
    expect(posted.at(-1)).toEqual({ type: 'setWeb', on: false });
    status({ ...offered, web: 'off' });
    chat.plusButton.click();
    expect($$('.popup .item')[2]!.querySelector('.hint svg')).toBeNull();
    pick(2);
    expect(posted.at(-1)).toEqual({ type: 'setWeb', on: true });
    status({ ...offered, web: 'odd' });
    chat.plusButton.click();
    expect($$('.popup .item')).toHaveLength(2);

    // Typing closes the menu: Enter would pick from it otherwise.
    type('look at');
    expect(chat.popup.element.hidden).toBe(true);
    vi.useFakeTimers();
    chat.plusButton.click();
    pick(1);
    expect(chat.input.value).toBe('look at @');
    vi.advanceTimersByTime(200);
    expect(posted.at(-1)).toEqual({ type: 'findFiles', query: '' });
    say({ type: 'files', query: '', files: ['src/a.ts'] });
    key(chat.input, 'Enter');
    expect(chat.input.value).toBe('look at @src/a.ts ');
  });

  it('"/" offers the skills where there are any, and the one picked takes the place of one typed', () => {
    expect(chat.slashButton.hidden).toBe(true);
    line({ type: 'system', subtype: 'init', slash_commands: ['review', 'release'] });
    expect(chat.slashButton.hidden).toBe(false);
    type('/rel the notes');
    chat.slashButton.click();
    expect(texts('.popup .item .label')).toEqual(['/review', '/release']);
    pick(0);
    expect(chat.input.value).toBe('/review the notes');
    expect(chat.input.selectionStart).toBe('/review '.length);
    type('');
    chat.slashButton.click();
    pick(1);
    expect(chat.input.value).toBe('/release ');
  });

  it('attaches files picked on the computer: images as images where the model reads them, other files by name', () => {
    type('see');
    say({ type: 'picked', files: [{ mention: '@src/a.ts' }, { mention: '@shot.png', image: { mediaType: 'image/png', data: 'AA' } }, { mention: '@"my notes.md"' }] });
    expect(chat.input.value).toBe('see @src/a.ts @"my notes.md" ');
    expect($$('.images .image')).toHaveLength(1);

    status({ ...offered, images: false });
    say({ type: 'picked', files: [{ mention: '@one.png', image: { mediaType: 'image/png', data: 'AA' } }] });
    say({ type: 'picked', files: [{ mention: '@a.png', image: { mediaType: 'image/png', data: 'AA' } }, { mention: '@b.png', image: { mediaType: 'image/png', data: 'BB' } }] });
    expect(texts('.note.error')).toEqual(['The model cannot read images: one.png was not attached.', 'The model cannot read images: a.png, b.png were not attached.']);
    expect($$('.images .image')).toHaveLength(1);
  });

  it('refuses pasted images when the model cannot read them', () => {
    status({ ...offered, images: false });
    const event = new Event('paste', { cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => new File([], 'x.png') }] } });
    chat.input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(texts('.note.error')).toEqual(['The model cannot read images: the pasted image was not attached.']);
    expect($$('.images .image')).toHaveLength(0);
  });

  it('records speech with the microphone where brain can write it down, and puts it into the box', () => {
    expect(chat.microphone.button.hidden).toBe(true);
    status(offered);
    expect(chat.microphone.button.hidden).toBe(false);
    type('please');
    chat.microphone.button.click();
    expect(posted.at(-1)).toEqual({ type: 'record', action: 'start' });
    expect(chat.microphone.button.dataset.state).toBe('starting');
    chat.microphone.button.click();
    expect(posted.filter((message) => message.type === 'record')).toHaveLength(1);
    say({ type: 'control', subtype: 'brain_record', ok: true, value: { recording: true } });
    expect(chat.microphone.button.dataset.state).toBe('on');
    expect(chat.microphone.button.title).toContain('Esc throws it away');
    chat.microphone.button.click();
    expect(posted.at(-1)).toEqual({ type: 'record', action: 'stop' });
    expect(chat.microphone.button.dataset.state).toBe('writing');
    say({ type: 'control', subtype: 'brain_record', ok: true, value: { text: ' fix the tests ' } });
    expect(chat.microphone.button.dataset.state).toBe('off');
    expect(chat.input.value).toBe('please fix the tests');

    // Nothing heard: nothing goes into the box.
    chat.microphone.button.click();
    say({ type: 'control', subtype: 'brain_record', ok: true, value: { recording: true } });
    chat.microphone.button.click();
    say({ type: 'control', subtype: 'brain_record', ok: true, value: { text: '' } });
    expect(chat.input.value).toBe('please fix the tests');
  });

  it('throws a recording away with Esc, also one that is starting, and says what went wrong', () => {
    status(offered);
    chat.microphone.button.click();
    key(chat.input, 'Escape');
    expect(posted.at(-1)).toEqual({ type: 'record', action: 'cancel' });
    expect(chat.microphone.button.dataset.state).toBe('off');
    // brain says the recording started, before it heard of the cancel: the button stays off.
    say({ type: 'control', subtype: 'brain_record', ok: true, value: { recording: true } });
    expect(chat.microphone.button.dataset.state).toBe('off');
    say({ type: 'control', subtype: 'brain_record', ok: true, value: { recording: false } });

    chat.microphone.button.click();
    say({ type: 'control', subtype: 'brain_record', ok: true, value: { recording: true } });
    // The model changed meanwhile and cannot hear: the button stays while it records, and goes after.
    status({ ...offered, voice: false });
    expect(chat.microphone.button.hidden).toBe(false);
    key(chat.input, 'Escape');
    expect(posted.at(-1)).toEqual({ type: 'record', action: 'cancel' });
    say({ type: 'control', subtype: 'brain_record', ok: true, value: { recording: false } });
    expect(chat.microphone.button.hidden).toBe(true);

    status(offered);
    chat.microphone.button.click();
    say({ type: 'control', subtype: 'brain_record', ok: false, value: {}, error: 'Nothing on this system can record from the microphone.' });
    expect(chat.microphone.button.dataset.state).toBe('off');
    expect(texts('.note.error')).toEqual(['Nothing on this system can record from the microphone.']);
  });
});

describe('a user faster than brain, or a bot', () => {
  const offered = { model: 'm', effort: 'auto', efforts: ['auto'], images: true, voice: true, web: 'on' };
  const recordAnswer = (value: Record<string, unknown>, ok = true) => say({ type: 'control', subtype: 'brain_record', ok, value, ...(ok ? {} : { error: 'No recording runs.' }) });
  const recordsAsked = () => posted.flatMap((message) => (message.type === 'record' ? [message.action] : []));

  it('asks for one recording however often the microphone is clicked while it starts or is written down', () => {
    say({ type: 'control', subtype: 'brain_status', ok: true, value: offered });
    for (let i = 0; i < 50; i++) chat.microphone.button.click();
    expect(recordsAsked()).toEqual(['start']);
    recordAnswer({ recording: true });
    for (let i = 0; i < 50; i++) chat.microphone.button.click();
    expect(recordsAsked()).toEqual(['start', 'stop']);
    expect(chat.microphone.button.dataset.state).toBe('writing');
  });

  it('keeps a recording started again after Esc, though the answers to the one thrown away come late', () => {
    say({ type: 'control', subtype: 'brain_status', ok: true, value: offered });
    chat.microphone.button.click();
    key(chat.input, 'Escape');
    chat.microphone.button.click();
    expect(recordsAsked()).toEqual(['start', 'cancel', 'start']);
    // brain answers in the order asked: the first start, its cancel, the second start.
    recordAnswer({ recording: true });
    recordAnswer({ recording: false });
    expect(chat.microphone.button.dataset.state).toBe('on');
    recordAnswer({ recording: true });
    expect(chat.microphone.button.dataset.state).toBe('on');
    // An error about a recording the window no longer waits for changes nothing either, and says nothing.
    recordAnswer({}, false);
    expect(chat.microphone.button.dataset.state).toBe('on');
    expect($$('.note')).toHaveLength(0);
  });

  it('keeps the mode of the last Shift+Tab, though the answers to the ones before come after it', () => {
    const modeAnswer = (mode: string, ok = true) => say({ type: 'control', subtype: 'set_permission_mode', ok, value: ok ? { mode } : {}, ...(ok ? {} : { error: 'No.' }) });
    for (let i = 0; i < 3; i++) key(chat.input, 'Tab', { shiftKey: true });
    expect(posted.flatMap((message) => (message.type === 'setMode' ? [message.mode] : []))).toEqual(['acceptEdits', 'plan', 'default']);
    modeAnswer('acceptEdits');
    expect(chat.modeButton.dataset.mode).toBe('default');
    // A fourth press goes on from what was pressed, not from an answer on its way.
    key(chat.input, 'Tab', { shiftKey: true });
    expect(posted.at(-1)).toEqual({ type: 'setMode', mode: 'acceptEdits' });
    modeAnswer('plan');
    modeAnswer('', false);
    expect(chat.modeButton.dataset.mode).toBe('acceptEdits');
    // The last answer says what brain set.
    modeAnswer('dontAsk');
    expect(chat.modeButton.dataset.mode).toBe('dontAsk');
    // A new brain answers nothing the one before was asked: the next answer counts.
    key(chat.input, 'Tab', { shiftKey: true });
    say({ type: 'started', resumed: true, keep: true });
    modeAnswer('plan');
    expect(chat.modeButton.dataset.mode).toBe('plan');
  });

  it('offers no files for the "@" of a message sent, though the search for them comes after it', () => {
    vi.useFakeTimers();
    type('fix @src');
    key(chat.input, 'Enter');
    vi.advanceTimersByTime(200);
    say({ type: 'files', query: 'src', files: ['src/a.ts'] });
    expect(posted.filter((message) => message.type === 'findFiles')).toHaveLength(0);
    expect(chat.popup.element.hidden).toBe(true);
    key(chat.input, 'Enter');
    expect(chat.input.value).toBe('');
  });

  it('shows no recording once brain has ended, or another brain started', () => {
    say({ type: 'control', subtype: 'brain_status', ok: true, value: offered });
    chat.microphone.button.click();
    recordAnswer({ recording: true });
    say({ type: 'exited', code: 1, problem: '' });
    expect(chat.microphone.button.dataset.state).toBe('off');

    chat.microphone.button.click();
    say({ type: 'started', resumed: false, keep: false });
    expect(chat.microphone.button.dataset.state).toBe('off');
    // The answer of the brain before is too late to count.
    recordAnswer({ recording: true });
    expect(chat.microphone.button.dataset.state).toBe('off');
  });

  it('answers a question once, however often its buttons are clicked or Enter is pressed', () => {
    line({ type: 'control_request', request_id: 'c', request: { subtype: 'brain_choose', title: 'Run it?', choices: [{ label: 'Yes' }, { label: 'No' }] } });
    line({ type: 'control_request', request_id: 'q', request: { subtype: 'brain_question', prompt: 'Name?' } });
    const [yes, no] = $$('.question button.choice') as HTMLButtonElement[];
    const field = $('.question input.answer') as HTMLInputElement;
    field.value = 'Ada';
    for (let i = 0; i < 10; i++) {
      yes!.click();
      no!.click();
      key(field, 'Enter');
    }
    expect(posted.filter((message) => message.type === 'answer')).toEqual([
      { type: 'answer', id: 'c', response: { picked: [0] } },
      { type: 'answer', id: 'q', response: { answer: 'Ada' } },
    ]);
  });

  it('counts messages sent in a burst until each has its result, and no further down than none', () => {
    for (let i = 0; i < 30; i++) {
      type(`message ${i}`);
      key(chat.input, 'Enter');
    }
    expect(posted.filter((message) => message.type === 'send')).toHaveLength(30);
    expect($$('.message.user')).toHaveLength(30);
    for (let i = 0; i < 29; i++) line({ type: 'result', subtype: 'success' });
    expect(chat.stopButton.hidden).toBe(false);
    // More results than messages, as a confused or hostile stream may write: the count stays at none.
    for (let i = 0; i < 5; i++) line({ type: 'result', subtype: 'success' });
    expect(chat.stopButton.hidden).toBe(true);
    type('one more');
    key(chat.input, 'Enter');
    expect(chat.stopButton.hidden).toBe(false);
  });

  it('sends nothing for Enter held down on an empty box', () => {
    for (let i = 0; i < 20; i++) key(chat.input, 'Enter');
    expect(posted.filter((message) => message.type === 'send')).toHaveLength(0);
  });

  it('shows the files of the newest "@" only, though older answers come after it', () => {
    vi.useFakeTimers();
    type('@a');
    vi.advanceTimersByTime(200);
    type('@ab');
    vi.advanceTimersByTime(200);
    say({ type: 'files', query: 'ab', files: ['ab.ts'] });
    say({ type: 'files', query: 'a', files: ['a.ts', 'ab.ts'] });
    expect(texts('.popup .item .label')).toEqual(['ab.ts']);
  });

  it('asks for files once the typing pauses, not for every key', () => {
    vi.useFakeTimers();
    for (const typed of ['@', '@s', '@sr', '@src', '@src/']) type(typed);
    vi.advanceTimersByTime(200);
    expect(posted.filter((message) => message.type === 'findFiles')).toEqual([{ type: 'findFiles', query: 'src/' }]);
  });
});

describe('clicks in the conversation', () => {
  it('opens links in the browser and files in the editor, copies code, and ignores the rest', async () => {
    assistant({ type: 'text', text: 'See [docs](https://example.com) and `src/app.ts:3`.\n\n```\ncode "here" <b>\n  & more\n```' });
    ($('a[data-link]') as HTMLElement).click();
    ($('a[data-file] code') as HTMLElement).click();
    expect(posted.slice(1)).toEqual([{ type: 'openLink', url: 'https://example.com' }, { type: 'openFile', path: 'src/app.ts:3' }]);

    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (value: string) => void copied.push(value) }, configurable: true });
    const copy = $('button.copy') as HTMLButtonElement;
    copy.click();
    await vi.waitFor(() => expect(copy.textContent).toBe('Copied'));
    // The code as it was written, not as the page shows it.
    expect(copied).toEqual(['code "here" <b>\n  & more']);
    // The editor may refuse the clipboard: the button says so.
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
    copy.click();
    await vi.waitFor(() => expect(copy.textContent).toBe('Not copied'));
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    copy.click();
    ($('.message.assistant p') as HTMLElement).click();
    // A click that lands on text, not on an element.
    $('.message.assistant p').firstChild!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(posted).toHaveLength(3);
  });
});

describe('the script the page loads', () => {
  it('starts the chat with the handle VS Code gives', async () => {
    document.body.replaceChildren();
    const sent: unknown[] = [];
    (globalThis as { acquireVsCodeApi?: () => unknown }).acquireVsCodeApi = () => ({ postMessage: (message: unknown) => sent.push(message) });
    await import('../vscode-extension/src/webview/index.js');
    expect(sent).toEqual([{ type: 'ready' }]);
    expect($('.composer')).not.toBeNull();
  });
});
