import type { KeyStroke } from './keybindings.js';
import { truncate } from './text.js';
import { GLYPH, pc, theme } from './theme.js';

/** The menus of the terminal as text and keys: what they show and what a key does in them. The Terminal class draws them. */

export interface Choice<T> {
  label: string;
  /** Short explanation shown next to the label. */
  hint?: string;
  value: T;
  /** A key that picks this entry directly, e.g. "y". */
  key?: string;
}

/**
 * Renders the rows of a selection menu. Hints and labels are shortened so that no row
 * reaches the last column: a wrapped row would break the redraw, which counts rows.
 */
export function menuLines(choices: ReadonlyArray<{ label: string; hint?: string }>, selected: number, columns: number): string[] {
  const entries = choices.map((choice) => ({ hint: choice.hint ?? '', label: truncate(choice.label, Math.max(4, columns - 3)) }));
  const labelWidth = Math.max(...entries.map((entry) => entry.label.length));
  const room = columns - labelWidth - 5; // marker, gaps and one spare column
  return entries.map((entry, i) => {
    let hint = entry.hint;
    if (room < 10) hint = '';
    else if (hint.length > room) hint = `${hint.slice(0, room - 1)}…`;
    const label = hint ? entry.label.padEnd(labelWidth) : entry.label;
    if (i === selected) return `${theme.accent(GLYPH.prompt)} ${theme.accent(pc.bold(label))}${hint ? `  ${hint}` : ''}`;
    return `  ${label}${hint ? `  ${pc.dim(hint)}` : ''}`;
  });
}

/** What a key does in a menu: nothing, a redraw, or the answer that closes the menu (with what the summary line says). */
export type MenuStep<R> = 'redraw' | undefined | { result: R; summary: string };

/** A menu as its keys see it. Esc, Ctrl+C and Ctrl+D, which every menu has, are not its business. */
export interface Menu<R> {
  /** Which keys there are, shown after the title where there is room. */
  keysHint: string;
  /** The rows of the menu for a width. */
  rows(columns: number): string[];
  /**
   * What a key does. `text` is the character it typed, `key` the key. `typing` is true while the
   * user may still be typing a message: then letters and digits do not answer.
   */
  press(text: string | undefined, key: KeyStroke | undefined, typing: boolean): MenuStep<R>;
}

/** The name of a key in a menu: "up", "enter", "j"; empty for no key. Ctrl+J is the line feed, which some programs send for Enter. */
function nameOf(key: KeyStroke | undefined): string {
  if (!key) return '';
  if (key.ctrl && key.key === 'j') return 'enter';
  return key.ctrl || key.alt ? '' : key.key;
}

/** The entry an arrow key (or j and k, or Tab) moves to; undefined for any other key. */
function moved(name: string, typing: boolean, index: number, count: number): number | undefined {
  if (name === 'up' || (name === 'k' && !typing)) return (index - 1 + count) % count;
  if (name === 'down' || name === 'tab' || (name === 'j' && !typing)) return (index + 1) % count;
  return undefined;
}

/** The entry a typed key picks: a choice's own key, or its number. Undefined for anything else. */
function pickedByKey<T>(choices: Choice<T>[], text: string): number | undefined {
  const byKey = choices.findIndex((choice) => choice.key === text.toLowerCase());
  if (byKey >= 0) return byKey;
  return /^[1-9]$/.test(text) && Number(text) <= choices.length ? Number(text) - 1 : undefined;
}

/** A menu navigated with the arrow keys (or j/k, a digit, or a choice's own key); Enter takes the entry. `choices` must not be empty. */
export function singleChoiceMenu<T>(choices: Choice<T>[], initial: number): Menu<T> {
  let index = Math.min(Math.max(initial, 0), choices.length - 1);
  const picked = (at: number) => {
    const choice = choices[at]!; // `at` is always the index of an entry
    return { result: choice.value, summary: choice.label };
  };
  return {
    keysHint: ' (↑/↓ to move, Enter to select)',
    rows: (columns) => menuLines(choices, index, columns),
    press(text, key, typing) {
      const name = nameOf(key);
      if (name === 'enter') return picked(index);
      const next = moved(name, typing, index, choices.length);
      if (next !== undefined) {
        index = next;
        return 'redraw';
      }
      if (!text || typing) return undefined;
      const at = pickedByKey(choices, text);
      return at === undefined ? undefined : picked(at);
    },
  };
}

/** A menu in which several entries can be ticked: Space (or a digit, or a choice's own key) ticks, Enter confirms. `choices` must not be empty. */
export function multipleChoiceMenu<T>(choices: Choice<T>[]): Menu<T[]> {
  const ticked = new Set<number>();
  const toggle = (at: number) => (ticked.has(at) ? ticked.delete(at) : ticked.add(at));
  let index = 0;
  return {
    keysHint: ' (↑/↓ to move, Space to tick, Enter to confirm)',
    rows: (columns) =>
      menuLines(
        choices.map((choice, i) => ({ label: `${ticked.has(i) ? '[x]' : '[ ]'} ${choice.label}`, hint: choice.hint })),
        index,
        columns,
      ),
    press(text, key, typing) {
      const name = nameOf(key);
      if (name === 'enter') {
        const chosen = choices.filter((_, i) => ticked.has(i));
        return { result: chosen.map((choice) => choice.value), summary: chosen.map((choice) => choice.label).join(', ') || 'none' };
      }
      const next = moved(name, typing, index, choices.length);
      if (next !== undefined) index = next;
      else if (name === 'space') toggle(index);
      else {
        if (!text || typing) return undefined;
        const at = pickedByKey(choices, text);
        if (at === undefined) return undefined;
        toggle(at);
      }
      return 'redraw';
    },
  };
}
