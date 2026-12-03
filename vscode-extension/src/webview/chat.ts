import type { ControlSubtype, HostApi, ImageData, PickedFile, SessionSummary, ToView } from '../protocol.js';
import { asList, asText, isRecord } from '../values.js';
import { button, make } from './dom.js';
import { ICONS } from './icons.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { Microphone } from './microphone.js';
import { Popup, type Item } from './popup.js';
import { QuestionCard } from './question.js';
import { ToolCards } from './tools.js';

/**
 * The chat window: the conversation as brain writes it on its stream (messages, thinking,
 * tool calls and their results, questions), and the box to write in: "+" for files from the
 * computer, context and the web, "/" for skills, the model and its effort, the microphone, the
 * permission mode, "@" for files and pasted images. What the model cannot do is not offered.
 */

type Line = Record<string, unknown>;

/** Shift+Tab goes through the modes as Claude Code's does; from any other mode it starts again at the first. */
const NEXT_MODE: Record<string, string> = { default: 'acceptEdits', acceptEdits: 'plan', plan: 'default' };
const MODE_LABELS: Record<string, string> = {
  default: 'Ask before edits',
  acceptEdits: 'Edit automatically',
  plan: 'Plan mode',
  dontAsk: "Don't ask",
  bypassPermissions: 'Allow everything',
};
const modeLabel = (mode: string): string => MODE_LABELS[mode] ?? mode;

/** How the window names an effort level. */
const effortLabel = (effort: string): string => (effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1));

/** An "@" being typed at the end of what is before the cursor, and the "/" of a skill at the start. */
const MENTION = /(^|\s)@[^\s@"]*$/;
const SKILL = /^\/\S*$/;
/** The start of an image as a data address. */
const DATA_URL = /^data:[^;]+;base64,/;
/** A question that comes this soon after a key pressed in the box does not take the keyboard. */
const TYPING_MS = 1500;
/** A streaming answer is drawn again at most this often: drawing it after every piece costs more the longer it gets. */
const RENDER_EVERY_MS = 50;

/** What the session offers, as brain says it (`brain_status`); until it has said, images are taken and nothing else is offered. */
interface Status {
  images: boolean;
  voice: boolean;
  web: 'on' | 'off' | 'none';
  effort: string;
  efforts: string[];
}

/** A block of an answer as it streams: the element in the conversation, and the part its text goes into. */
interface Block {
  element: HTMLElement;
  body: HTMLElement;
}

type BlockKind = 'text' | 'thinking';

/** "5 min ago", "yesterday" and so on, for the list of earlier conversations. */
export function ago(iso: string, now = Date.now()): string {
  const minutes = Math.round((now - new Date(iso).getTime()) / 60_000);
  if (!(minutes >= 1)) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export class Chat {
  readonly log: HTMLElement;
  readonly input: HTMLTextAreaElement;
  readonly modeButton: HTMLButtonElement;
  readonly modelButton: HTMLButtonElement;
  readonly plusButton: HTMLButtonElement;
  readonly slashButton: HTMLButtonElement;
  readonly microphone: Microphone;
  readonly selection: HTMLElement;
  readonly imagesRow: HTMLElement;
  readonly popup: Popup;
  readonly sendButton: HTMLButtonElement;
  readonly stopButton: HTMLButtonElement;
  readonly working: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly tools: ToolCards;
  /** Messages sent whose result has not come yet. */
  private pending = 0;
  /** Esc was pressed: the next result is that of the message it stopped. */
  private interrupting = false;
  /** Changes of the mode asked for whose answer has not come: until the last has, the mode shown is the one asked for. */
  private modesAsked = 0;
  /** The block that streams now, and its text so far. */
  private streaming: { kind: BlockKind; block: Block; text: string } | undefined;
  /** Set while pieces wait to be drawn. */
  private drawTimer: ReturnType<typeof setTimeout> | undefined;
  /** The blocks that streamed for the message still to come, by kind and in order: the whole message replaces them. */
  private streamed: Record<BlockKind, Block[]> = { text: [], thinking: [] };
  /** The questions brain waits for, by id. */
  private readonly questions = new Map<string, QuestionCard>();
  private images: ImageData[] = [];
  private slashCommands: string[] = [];
  private mode = 'default';
  private status: Status = { images: true, voice: false, web: 'none', effort: 'auto', efforts: [] };
  private model = '';
  /** The "@" being typed: where it starts, and what follows it. */
  private mention: { start: number; query: string } | undefined;
  private findTimer: ReturnType<typeof setTimeout> | undefined;
  /** False once the user scrolled up: new output does not pull the view down then. */
  private following = true;
  /** When a key was last pressed in the box. */
  private typedAt = 0;

  constructor(
    private readonly doc: Document,
    private readonly host: HostApi,
  ) {
    const body = doc.body;
    const bar = this.make('header', 'bar');
    bar.append(this.make('span', 'title', 'brain'), this.make('span', 'spacer'));
    bar.append(this.button('icon', ICONS.history, 'Earlier conversations', () => host.postMessage({ type: 'history' })));
    bar.append(this.button('icon', ICONS.plus, 'New conversation', () => host.postMessage({ type: 'newChat' })));
    bar.append(this.button('icon', ICONS.terminal, 'Open brain in a terminal', () => host.postMessage({ type: 'openTerminal' })));

    this.log = this.make('main', 'log');
    this.empty = this.make('div', 'empty');
    const logo = this.make('img', 'logo');
    logo.src = body.dataset.logo ?? '';
    logo.alt = '';
    this.empty.append(logo, this.make('h1', '', 'What should brain do?'), this.make('p', '', 'Ask about this project, or tell brain what to change. Type @ to name a file, / for a skill; paste images with Ctrl+V.'));
    this.working = this.make('div', 'working', 'brain is working… Esc to stop');
    this.log.append(this.empty);
    this.log.addEventListener('scroll', () => (this.following = this.log.scrollTop + this.log.clientHeight >= this.log.scrollHeight - 30));
    this.log.addEventListener('click', (event) => this.clicked(event));
    this.tools = new ToolCards(doc);

    this.popup = new Popup(doc);

    const composer = this.make('footer', 'composer');
    this.imagesRow = this.make('div', 'images');
    this.input = this.make('textarea', 'input');
    this.input.rows = 1;
    this.input.placeholder = 'Ask brain… (@ for files, / for skills)';
    this.input.addEventListener('keydown', (event) => this.key(event));
    this.input.addEventListener('input', () => this.typed());
    this.input.addEventListener('paste', (event) => this.pasted(event));
    const row = this.make('div', 'row');
    this.plusButton = this.button('icon plus', ICONS.plus, 'Add files, context or the web', () => this.openPlus());
    this.slashButton = this.button('icon slash', ICONS.slash, 'Skills', () => this.openSlash());
    this.slashButton.hidden = true;
    this.modeButton = this.button('pill mode', escapeHtml(modeLabel('default')), 'Permission mode (Shift+Tab)', () => this.nextMode());
    this.modelButton = this.button('pill model', '', 'Model and effort', () => host.postMessage({ type: 'listModels' }));
    this.microphone = new Microphone(doc, (action) => host.postMessage({ type: 'record', action }));
    this.selection = this.make('span', 'chip selection');
    this.selection.title = 'brain sees the file in front and what is selected in it';
    this.selection.hidden = true;
    this.stopButton = this.button('round stop', ICONS.stop, 'Stop (Esc)', () => this.interrupt());
    this.sendButton = this.button('round send', ICONS.send, 'Send (Enter)', () => this.submit());
    row.append(this.plusButton, this.slashButton, this.modelButton, this.selection, this.make('span', 'spacer'), this.microphone.button, this.modeButton, this.stopButton, this.sendButton);
    composer.append(this.imagesRow, this.input, row);

    body.append(bar, this.log, this.popup.element, composer);
    this.update();
    host.postMessage({ type: 'ready' });
  }

  private make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', content?: string): HTMLElementTagNameMap[K] {
    return make(this.doc, tag, className, content);
  }

  private button(className: string, html: string, title: string, action: () => void): HTMLButtonElement {
    return button(this.doc, className, html, title, action);
  }

  /** Adds to the conversation and keeps the newest part in view, unless the user scrolled up. */
  private add(element: HTMLElement): HTMLElement {
    this.empty.remove();
    this.log.insertBefore(element, this.working.parentNode === this.log ? this.working : null);
    this.scroll();
    return element;
  }

  private scroll(): void {
    if (this.following) this.log.scrollTop = this.log.scrollHeight;
  }

  private note(message: string, tone: 'info' | 'error' = 'info'): HTMLElement {
    return this.add(this.make('div', `note ${tone}`, message));
  }

  /** Shows whether brain works: the stop button and the line at the end. */
  private update(): void {
    const busy = this.pending > 0;
    this.stopButton.hidden = !busy;
    if (busy && this.working.parentNode !== this.log) this.add(this.working);
    if (!busy) this.working.remove();
  }

  // ---------------------------------------------------------------- what the extension says

  receive(message: ToView): void {
    switch (message.type) {
      case 'started':
        // The brain before is gone, and with it the answers to what it was asked; its
        // "Start again" would end the one that runs now.
        this.modesAsked = 0;
        for (const restart of this.log.querySelectorAll<HTMLButtonElement>('button.restart')) restart.disabled = true;
        if (!message.keep) this.restart();
        return;
      case 'busy':
        this.pending = message.count;
        return this.update();
      case 'line':
        return this.line(message.line);
      case 'exited':
        return this.exited(message.code, message.problem);
      case 'control':
        return this.controlled(message.subtype, message.ok, message.value, message.error);
      case 'history':
        return this.showHistory(message.sessions);
      case 'files':
        return this.showFiles(message.query, message.files);
      case 'picked':
        return this.picked(message.files);
      case 'selection':
        this.selection.hidden = !message.label;
        this.selection.textContent = message.label ?? '';
        return;
    }
  }

  /** A new brain: the conversation starts empty (an earlier one comes as its "history" line). */
  private restart(): void {
    this.log.replaceChildren(this.empty);
    this.tools.clear();
    this.questions.clear();
    this.endStream();
    this.pending = 0;
    this.interrupting = false;
    this.following = true;
    // The brain before took its recording with it.
    this.microphone.ended();
    this.update();
  }

  private exited(code: number | null, problem: string): void {
    this.pending = 0;
    this.interrupting = false;
    this.endStream();
    this.microphone.ended();
    for (const id of [...this.questions.keys()]) this.endQuestion(id, '(no longer asked)');
    this.update();
    const note = this.note(code === 0 ? 'brain has ended.' : `brain stopped${problem ? ':' : '.'}`, code === 0 ? 'info' : 'error');
    if (problem && code !== 0) note.append(this.make('pre', '', problem));
    note.append(this.button('link restart', 'Start again', 'Start brain again, with this conversation', () => this.host.postMessage({ type: 'restart' })));
  }

  private controlled(subtype: ControlSubtype, ok: boolean, value: Line, error: string | undefined): void {
    if (subtype === 'brain_record') {
      const said = this.microphone.answered(ok, value);
      // An answer the window no longer waits for, as after Esc, is left out, an error too.
      if (said === undefined) return;
      if (said) this.typeAtCursor(said);
    }
    // A brain older than the window knows no status: the window then offers what it always did.
    if (!ok && subtype === 'brain_status') return;
    if (subtype === 'set_permission_mode') this.modesAsked = Math.max(0, this.modesAsked - 1);
    if (!ok) {
      this.note(error ?? 'brain could not do that.', 'error');
      return;
    }
    switch (subtype) {
      case 'set_permission_mode':
        // A later change is on its way: the mode it shows stays.
        if (!this.modesAsked) this.showMode(asText(value.mode));
        return;
      case 'brain_models':
        return this.showModels(asList(value.models).map(String), asText(value.current));
      case 'set_model':
      case 'set_effort':
      case 'set_web':
      case 'brain_status':
        return this.showStatus(value);
      case 'brain_record':
        return; // taken above
    }
  }

  /** What the session offers now: the model and its effort, and the buttons for what the model can do. */
  private showStatus(value: Line): void {
    const web = value.web === 'on' || value.web === 'off' ? value.web : 'none';
    this.status = { images: value.images !== false, voice: value.voice === true, web, effort: asText(value.effort) || 'auto', efforts: asList(value.efforts).map(String) };
    this.microphone.offer(this.status.voice);
    this.showModel(asText(value.model) || this.model);
  }

  private showModel(model: string): void {
    this.model = model;
    const effort = this.status.effort === 'auto' ? '' : effortLabel(this.status.effort);
    this.modelButton.replaceChildren(this.make('span', 'name', model), ...(effort ? [this.make('span', 'effort', effort)] : []));
  }

  /** The models to choose from, and below them how hard the model thinks. */
  private showModels(models: string[], current: string): void {
    const efforts = this.status.efforts.map((effort, i): Item => ({
      label: effort === 'auto' ? 'Auto' : effortLabel(effort),
      hint: effort === 'auto' ? 'the model decides' : undefined,
      checked: effort === this.status.effort,
      section: i === 0 ? 'Effort' : undefined,
      pick: () => this.host.postMessage({ type: 'setEffort', effort }),
    }));
    const choices = models.map((model, i): Item => ({ label: model, checked: model === current, section: i === 0 && efforts.length ? 'Model' : undefined, pick: () => this.host.postMessage({ type: 'setModel', model }) }));
    this.popup.show([...choices, ...efforts]);
  }

  /** "+": files from the computer, context from the project, and the web, where the session has it. */
  private openPlus(): void {
    const items: Item[] = [
      { label: 'Upload from computer', icon: ICONS.upload, pick: () => this.host.postMessage({ type: 'pickFiles' }) },
      { label: 'Add context', hint: '@', icon: ICONS.context, pick: () => this.addMention() },
    ];
    const { web } = this.status;
    if (web !== 'none') items.push({ label: 'Browse the web', icon: ICONS.web, checked: web === 'on', pick: () => this.switchWeb(web !== 'on') });
    this.popup.show(items);
  }

  /** The web on or off, shown at once, so that the next "+" before brain answers offers the way back. */
  private switchWeb(on: boolean): void {
    this.status = { ...this.status, web: on ? 'on' : 'off' };
    this.host.postMessage({ type: 'setWeb', on });
  }

  /** "/": the skills; the one picked takes the place of one typed at the start. */
  private openSlash(): void {
    this.popup.show(this.slashCommands.map((name) => ({ label: `/${name}`, pick: () => this.setInput(`/${name} ${this.input.value.replace(/^\/\S*\s*/, '')}`, name.length + 2) })));
  }

  /** "Add context": an "@" at the cursor, which offers the files of the project. */
  private addMention(): void {
    this.typeAtCursor('@');
    this.typed();
  }

  private setInput(value: string, caret: number): void {
    this.input.value = value;
    this.input.setSelectionRange(caret, caret);
    this.input.focus();
  }

  /** Types `inserted` at the cursor, apart from a word before it. */
  private typeAtCursor(inserted: string): void {
    const at = this.input.selectionStart;
    const before = this.input.value.slice(0, at);
    const gap = before && !/\s$/.test(before) ? ' ' : '';
    this.setInput(before + gap + inserted + this.input.value.slice(this.input.selectionEnd), at + gap.length + inserted.length);
  }

  /** Files picked on the computer: images go along as images, where the model reads them; other files are named with "@". */
  private picked(files: PickedFile[]): void {
    const refused: string[] = [];
    for (const file of files) {
      if (file.image && this.status.images) this.attach(`data:${file.image.mediaType};base64,${file.image.data}`);
      else if (file.image) refused.push(file.mention.slice(1));
      else this.typeAtCursor(`${file.mention} `);
    }
    if (refused.length) this.note(`The model cannot read images: ${refused.join(', ')} ${refused.length === 1 ? 'was' : 'were'} not attached.`, 'error');
  }

  private showMode(mode: string): void {
    this.mode = mode;
    this.modeButton.textContent = modeLabel(mode);
    this.modeButton.dataset.mode = mode;
  }

  /** Shift+Tab: the next mode, shown at once, so that a second press before brain answers goes one further. */
  private nextMode(): void {
    const next = NEXT_MODE[this.mode] ?? 'default';
    this.showMode(next);
    this.modesAsked += 1;
    this.host.postMessage({ type: 'setMode', mode: next });
  }

  private showHistory(sessions: SessionSummary[]): void {
    if (!sessions.length) {
      this.note('There are no earlier conversations in this folder.');
      return;
    }
    this.popup.show(sessions.map((session) => ({ label: session.title, hint: ago(session.updated), pick: () => this.host.postMessage({ type: 'resume', id: session.id }) })));
  }

  private showFiles(query: string, files: string[]): void {
    const mention = this.mention;
    if (mention?.query !== query) return;
    this.popup.show(files.map((file) => ({ label: file, pick: () => this.insert(mention.start, /\s/.test(file) ? `@"${file}" ` : `@${file} `) })));
  }

  // ---------------------------------------------------------------- the stream

  private line(line: Line): void {
    // What sub-agents do stays inside their tool call.
    if (line.parent_tool_use_id) return;
    switch (line.type) {
      case 'system':
        return this.system(line);
      case 'stream_event': {
        const delta = isRecord(line.event) && isRecord(line.event.delta) ? line.event.delta : {};
        // Other events, such as where a block starts or ends, change nothing that is shown.
        if (delta.type === 'thinking_delta') this.stream('thinking', asText(delta.thinking));
        else if (delta.type === 'text_delta') this.stream('text', asText(delta.text));
        return;
      }
      case 'assistant':
      case 'user':
        return this.message(line.type, isRecord(line.message) ? asList(line.message.content) : []);
      case 'result':
        return this.result(line);
      case 'control_request':
        return this.question(asText(line.request_id), isRecord(line.request) ? line.request : {});
      case 'control_cancel_request':
        return this.endQuestion(asText(line.request_id), '(no longer asked)');
    }
  }

  private system(line: Line): void {
    if (line.subtype === 'init') {
      this.showModel(asText(line.model));
      this.showMode(asText(line.permissionMode) || 'default');
      this.slashCommands = asList(line.slash_commands).map(String);
      this.slashButton.hidden = !this.slashCommands.length;
      this.host.postMessage({ type: 'status' });
    } else if (line.subtype === 'history') {
      for (const message of asList(line.messages).filter(isRecord)) this.message(message.role === 'assistant' ? 'assistant' : 'user', asList(message.content), true);
      this.note('The conversation goes on from here.');
    } else if (line.subtype === 'compact_boundary') {
      this.note('The conversation so far was summarized, to make room.');
    }
  }

  /** The blocks of a message: answers, thinking and tool calls of brain; tool results, and in an earlier conversation what the user wrote. */
  private message(role: 'assistant' | 'user', blocks: unknown[], earlier = false): void {
    for (const block of blocks.filter(isRecord)) {
      if (block.type === 'text' && role === 'assistant') this.settle('text', asText(block.text));
      else if (block.type === 'text' && earlier) this.userMessage(asText(block.text), 0);
      else if (block.type === 'thinking') this.settle('thinking', asText(block.thinking));
      else if (block.type === 'tool_use') this.toolCall(asText(block.id), asText(block.name), block.input);
      else if (block.type === 'tool_result') this.tools.result(asText(block.tool_use_id), asText(block.content), block.is_error === true);
    }
  }

  /** A new block of an answer in the conversation: text, or thinking that opens to show it. */
  private newBlock(kind: BlockKind): Block {
    if (kind === 'text') {
      const element = this.add(this.make('div', 'message assistant markdown'));
      return { element, body: element };
    }
    const element = this.make('details', 'thinking');
    const body = this.make('div', 'body');
    element.append(this.make('summary', '', 'Thinking'), body);
    return { element: this.add(element), body };
  }

  private render(kind: BlockKind, block: Block, content: string): void {
    if (kind === 'text') block.body.innerHTML = renderMarkdown(content);
    else block.body.textContent = content;
    this.scroll();
  }

  /** A piece of an answer as it arrives; it is drawn with the pieces that follow it soon. */
  private stream(kind: BlockKind, piece: string): void {
    if (this.streaming?.kind !== kind) {
      // The block before is complete as far as it streamed.
      this.drawStream();
      const block = this.newBlock(kind);
      this.streaming = { kind, block, text: '' };
      this.streamed[kind].push(block);
    }
    this.streaming.text += piece;
    this.drawTimer ??= setTimeout(() => this.drawStream(), RENDER_EVERY_MS);
  }

  /** Draws what streamed so far of the block that streams now. */
  private drawStream(): void {
    clearTimeout(this.drawTimer);
    this.drawTimer = undefined;
    if (this.streaming) this.render(this.streaming.kind, this.streaming.block, this.streaming.text);
  }

  /** A whole block: it replaces what streamed of it, the first block of its kind that streamed. */
  private settle(kind: BlockKind, content: string): void {
    const block = this.streamed[kind].shift() ?? this.newBlock(kind);
    this.drawStream();
    this.streaming = undefined;
    this.render(kind, block, content);
  }

  /** No more pieces come for what streams: it stays as far as it came, as after a stop. */
  private endStream(): void {
    this.drawStream();
    this.streaming = undefined;
    this.streamed = { text: [], thinking: [] };
  }

  private toolCall(id: string, name: string, input: unknown): void {
    this.endStream();
    this.add(this.tools.call(id, name, input));
  }

  private result(line: Line): void {
    // Esc stops the message brain works on; those that wait after it still run. brain says which
    // result it stopped, also when that is the next message, as the Esc came just as one ended;
    // of a brain older than the window, the result after the Esc counts.
    const stopped = typeof line.interrupted === 'boolean' ? line.interrupted : this.interrupting;
    this.interrupting = false;
    this.pending = Math.max(0, this.pending - 1);
    this.endStream();
    this.tools.stopRunning();
    if (line.subtype === 'success') {
      const usage = isRecord(line.usage) ? line.usage : {};
      const tokens = Number(usage.input_tokens ?? 0) + Number(usage.output_tokens ?? 0);
      const cost = Number(line.total_cost_usd ?? 0);
      const parts = [`${(Number(line.duration_ms ?? 0) / 1000).toFixed(1)} s`, `${tokens.toLocaleString('en')} tokens`, ...(cost ? [`$${cost.toFixed(cost < 0.01 ? 4 : 2)}`] : [])];
      this.add(this.make('div', 'meta', parts.join(' · ')));
    } else if (stopped) {
      this.note('Stopped.');
    } else if (line.subtype === 'error_max_turns') {
      this.note('brain stopped: it took as many steps as one message may take.', 'error');
    } else {
      const errors = asList(line.errors).map(String);
      this.note(errors.length ? errors.join('\n') : 'Something went wrong. brain says more on the output of the extension host, or start it in a terminal to see.', 'error');
    }
    this.update();
  }

  // ---------------------------------------------------------------- questions

  private question(id: string, request: Line): void {
    this.endStream();
    const card = new QuestionCard(this.doc, request, (response, said) => {
      // Once: a second click, or Enter held down, would answer again.
      if (this.questions.get(id) !== card) return;
      this.host.postMessage({ type: 'answer', id, response });
      this.endQuestion(id, said);
    });
    this.add(card.element);
    this.questions.set(id, card);
    // Keys meant for the box must not answer, such as an Enter or a space that approves a command
    // not yet read: while something is written in the box, or was typed there a moment ago, the
    // card waits for a click.
    const typing = this.doc.activeElement === this.input && (this.input.value !== '' || Date.now() - this.typedAt < TYPING_MS);
    if (!typing) card.focus();
  }

  /** brain has its answer, or no longer waits for one; the card shows `said`. */
  private endQuestion(id: string, said: string): void {
    this.questions.get(id)?.close(said);
    this.questions.delete(id);
  }

  // ---------------------------------------------------------------- writing

  private userMessage(content: string, images: number): void {
    const bubble = this.make('div', 'message user', content);
    if (images) bubble.append(this.make('div', 'attached', images === 1 ? '1 image' : `${images} images`));
    this.add(bubble);
  }

  submit(): void {
    const content = this.input.value.trim();
    if (!content && !this.images.length) return;
    this.host.postMessage({ type: 'send', text: content, images: this.images });
    this.following = true;
    this.userMessage(content, this.images.length);
    this.input.value = '';
    // An "@" of the message sent offers no files any more, though the search for them is on its way.
    clearTimeout(this.findTimer);
    this.mention = undefined;
    this.images = [];
    this.imagesRow.replaceChildren();
    this.popup.close();
    this.pending += 1;
    this.update();
  }

  private interrupt(): void {
    this.interrupting = true;
    this.host.postMessage({ type: 'interrupt' });
  }

  private key(event: KeyboardEvent): void {
    this.typedAt = Date.now();
    // Shift+Tab changes the mode, also while a list is open; Tab alone picks from it.
    if (!(event.key === 'Tab' && event.shiftKey) && this.popup.key(event.key)) return event.preventDefault();
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      this.submit();
    } else if (event.key === 'Tab' && event.shiftKey) {
      event.preventDefault();
      this.nextMode();
    } else if (event.key === 'Escape' && this.microphone.recording) {
      this.microphone.cancel();
    } else if (event.key === 'Escape' && this.pending) {
      this.interrupt();
    }
  }

  /** Looks at what is being typed: "@" offers files, "/" at the start offers the skills. */
  private typed(): void {
    const before = this.input.value.slice(0, this.input.selectionStart);
    clearTimeout(this.findTimer);
    this.mention = undefined;
    if (MENTION.test(before)) {
      // What follows the last "@": the query holds none.
      const query = before.slice(before.lastIndexOf('@') + 1);
      this.mention = { start: before.length - query.length - 1, query };
      this.findTimer = setTimeout(() => this.host.postMessage({ type: 'findFiles', query }), 120);
    } else if (SKILL.test(before)) {
      const matching = this.slashCommands.filter((name) => name.startsWith(before.slice(1)));
      this.popup.show(matching.map((name) => ({ label: `/${name}`, pick: () => this.insert(0, `/${name} `) })));
    } else {
      this.popup.close();
    }
  }

  /** Puts `inserted` in place of what was typed from `start` to the cursor. */
  private insert(start: number, inserted: string): void {
    const value = this.input.value;
    const end = this.input.selectionStart;
    this.input.value = value.slice(0, start) + inserted + value.slice(end);
    const caret = start + inserted.length;
    this.input.setSelectionRange(caret, caret);
    this.mention = undefined;
    this.input.focus();
  }

  private pasted(event: ClipboardEvent): void {
    const files = [...(event.clipboardData?.items ?? [])].flatMap((item) => {
      const file = item.kind === 'file' && item.type.startsWith('image/') ? item.getAsFile() : null;
      return file ? [file] : [];
    });
    if (!files.length) return;
    event.preventDefault();
    if (!this.status.images) {
      this.note('The model cannot read images: the pasted image was not attached.', 'error');
      return;
    }
    for (const file of files) {
      const reader = new FileReader();
      reader.addEventListener('load', () => this.attach(String(reader.result)));
      reader.readAsDataURL(file);
    }
  }

  /** An image, as a data address: it is shown above the box and goes with the next message. */
  attach(dataUrl: string): void {
    const head = DATA_URL.exec(dataUrl);
    if (!head) return;
    const image: ImageData = { mediaType: head[0].slice('data:'.length, -';base64,'.length), data: dataUrl.slice(head[0].length) };
    this.images.push(image);
    const chip = this.make('span', 'image');
    const preview = this.make('img');
    preview.src = dataUrl;
    chip.append(
      preview,
      this.button('remove', '×', 'Remove this image', () => {
        this.images = this.images.filter((item) => item !== image);
        chip.remove();
      }),
    );
    this.imagesRow.append(chip);
  }

  // ---------------------------------------------------------------- clicks in the conversation

  private clicked(event: MouseEvent): void {
    // A click lands on an element; something else, such as a text, is no link and no button.
    const target = event.target;
    if (!(target instanceof Element)) return;
    const link = target.closest('a');
    const button = target.closest('button');
    // The copy button of a block of code carries the code.
    const code = button?.dataset.copy;
    if (link?.dataset.link) {
      event.preventDefault();
      this.host.postMessage({ type: 'openLink', url: link.dataset.link });
    } else if (link?.dataset.file) {
      event.preventDefault();
      this.host.postMessage({ type: 'openFile', path: link.dataset.file });
    } else if (button && code !== undefined) {
      void navigator.clipboard
        ?.writeText(code)
        .then(() => 'Copied', () => 'Not copied')
        .then((said) => (button.textContent = said));
    }
  }
}

/** Starts the chat window in `view`, talking to the extension through `host`, which answers through the window's messages. */
export function startChat(view: Window, host: HostApi): Chat {
  const chat = new Chat(view.document, host);
  view.addEventListener('message', (event: MessageEvent<ToView>) => chat.receive(event.data));
  return chat;
}
