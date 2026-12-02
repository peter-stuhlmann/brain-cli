import { make } from './dom.js';
import { ICONS } from './icons.js';

/** An entry: `icon` is markup of the page, never text from outside; `checked` shows a tick; `section` starts a group headed so. */
export interface Item {
  label: string;
  hint?: string;
  icon?: string;
  checked?: boolean;
  section?: string;
  pick: () => void;
}

/** An entry as the popup shows it. */
interface Entry {
  item: Item;
  row: HTMLElement;
}

/**
 * The list that opens above the box to pick from: files for "@", the skills, the models and
 * efforts, the "+" menu, earlier conversations. The arrows move through it, Enter or Tab picks,
 * Esc closes it, and so does a click anywhere else.
 */
export class Popup {
  readonly element: HTMLElement;
  private entries: Entry[] = [];
  /** The entry Enter picks; none while the popup is closed. */
  private chosen: Entry | undefined;

  constructor(private readonly doc: Document) {
    this.element = make(doc, 'div', 'popup');
    this.element.hidden = true;
    doc.addEventListener('mousedown', (event) => {
      if (!event.composedPath().includes(this.element)) this.close();
    });
  }

  /** Opens with these entries, the first one chosen; without any it closes. */
  show(items: Item[]): void {
    this.entries = items.map((item, i) => {
      const label = make(this.doc, 'span', 'label', item.label);
      if (item.icon) label.insertAdjacentHTML('afterbegin', item.icon);
      const hint = make(this.doc, 'span', 'hint', item.hint ?? '');
      if (item.checked) hint.insertAdjacentHTML('beforeend', ICONS.check);
      const row = make(this.doc, 'div', 'item');
      row.append(label, hint);
      row.addEventListener('mousedown', (event) => {
        event.preventDefault(); // the box keeps the focus
        this.pick(item);
      });
      row.addEventListener('mousemove', () => this.choose(i));
      return { item, row };
    });
    this.element.replaceChildren(...this.entries.flatMap(({ item, row }) => (item.section ? [make(this.doc, 'div', 'section', item.section), row] : [row])));
    this.element.hidden = !this.entries.length;
    this.chosen = undefined;
    this.choose(0);
  }

  close(): void {
    this.show([]);
  }

  /** A key pressed in the box; true when the popup is open and took it. */
  key(key: string): boolean {
    const chosen = this.chosen;
    if (!chosen) return false;
    const step = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0;
    const count = this.entries.length;
    if (step) this.choose((this.entries.indexOf(chosen) + step + count) % count);
    else if (key === 'Enter' || key === 'Tab') this.pick(chosen.item);
    else if (key === 'Escape') this.close();
    else return false;
    return true;
  }

  /** Closes first: what is picked may open the popup again, with other entries. */
  private pick(item: Item): void {
    this.close();
    item.pick();
  }

  private choose(index: number): void {
    this.entries.forEach((entry, i) => {
      entry.row.classList.toggle('chosen', i === index);
      if (i !== index) return;
      this.chosen = entry;
      entry.row.scrollIntoView({ block: 'nearest' });
    });
  }
}
