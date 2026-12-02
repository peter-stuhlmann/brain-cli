import { asText, isRecord } from '../values.js';
import { make } from './dom.js';

/** How the tools are named on their cards. */
const TOOL_LABELS: Record<string, string> = {
  shell: 'Run',
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  notebook_edit: 'Edit notebook',
  list_dir: 'List',
  glob: 'Find files',
  grep: 'Search',
  web_fetch: 'Fetch',
  web_search: 'Web search',
  task: 'Agent',
  todo_write: 'Todos',
  ask_user: 'Question',
};

/** The fields of a tool's input that say best what it does, in this order. */
const DETAIL_FIELDS = ['command', 'path', 'file_path', 'pattern', 'url', 'query', 'description'];
/** Longer output is cut on the card. */
const OUTPUT_SHOWN = 10_000;

/** What a tool card says about the call in its headline. */
export function toolDetail(input: unknown): string {
  if (!isRecord(input)) return '';
  // The first of the fields that say most, then any text of the input.
  const values = [...DETAIL_FIELDS.map((field) => input[field]), ...Object.values(input)];
  return asText(values.find((value) => typeof value === 'string' && value));
}

/** What a tool card shows of the call when opened: the change as removed and added lines, the command, or the input. */
export function toolInput(name: string, input: unknown): { text: string; diff: boolean } {
  const fields = isRecord(input) ? input : {};
  const before = fields.old_string ?? fields.old_text;
  const after = fields.new_string ?? fields.new_text;
  if (typeof before === 'string' && typeof after === 'string') {
    const lines = [...before.split('\n').map((line) => `- ${line}`), ...after.split('\n').map((line) => `+ ${line}`)];
    return { text: lines.join('\n'), diff: true };
  }
  if (name === 'shell' && typeof fields.command === 'string') return { text: `$ ${fields.command}`, diff: false };
  return { text: JSON.stringify(input, null, 2), diff: false };
}

/** A card, and the part of it that opens. */
interface Card {
  element: HTMLElement;
  body: HTMLElement;
}

/** The tool calls of the conversation, as cards that open to show the call and, once it is done, what came of it. */
export class ToolCards {
  private readonly cards = new Map<string, Card>();

  constructor(private readonly doc: Document) {}

  /** A call: its card, running, for the conversation to show. */
  call(id: string, name: string, input: unknown): HTMLElement {
    const element = make(this.doc, 'details', 'tool running');
    const summary = make(this.doc, 'summary');
    summary.append(make(this.doc, 'span', 'status'), make(this.doc, 'span', 'name', TOOL_LABELS[name] ?? name), make(this.doc, 'span', 'detail', toolDetail(input)));
    const shown = toolInput(name, input);
    const body = make(this.doc, 'div', 'body');
    body.append(make(this.doc, 'pre', shown.diff ? 'input diff' : 'input', shown.text));
    element.append(summary, body);
    this.cards.set(id, { element, body });
    return element;
  }

  /** The result of a call; one for a call without a card is left out. */
  result(id: string, output: string, failed: boolean): void {
    const card = this.cards.get(id);
    if (!card) return;
    card.element.classList.remove('running');
    card.element.classList.add(failed ? 'failed' : 'done');
    const cut = output.length > OUTPUT_SHOWN ? `${output.slice(0, OUTPUT_SHOWN)}\n… (${output.length - OUTPUT_SHOWN} more characters)` : output;
    if (cut) card.body.append(make(this.doc, 'pre', 'output', cut));
  }

  /** The turn ended: a call that never got its result was stopped. */
  stopRunning(): void {
    for (const { element } of this.cards.values()) element.classList.replace('running', 'failed');
  }

  clear(): void {
    this.cards.clear();
  }
}
