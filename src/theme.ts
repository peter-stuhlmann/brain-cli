import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import picocolors from 'picocolors';
import { errorMessage } from './text.js';

/**
 * True when colours are wanted: picocolors finds that they can be shown (NO_COLOR is not set, among
 * other things), and a terminal is attached or FORCE_COLOR asks for them anyway.
 */
export function colorWanted(supported: boolean, outputs: ReadonlyArray<{ isTTY?: boolean }>, env: NodeJS.ProcessEnv): boolean {
  return supported && (outputs.some((output) => output.isTTY) || Boolean(env.FORCE_COLOR));
}

/** Escape codes are only written when colours are wanted (see `colorWanted`). `setColor` changes it. */
export let COLOR = colorWanted(picocolors.isColorSupported, [process.stderr, process.stdout], process.env);

/** The plain styles (bold, dim, red, …), which write nothing but the text while colours are off. */
export const pc = picocolors.createColors(COLOR);

/** Switches all escape codes for colours and styles on or off, e.g. for a test that looks at them. */
export function setColor(on: boolean): void {
  COLOR = on;
  Object.assign(pc, picocolors.createColors(on));
}

/**
 * A colour: one of the 256 codes every common terminal knows (0 to 15 are the ANSI colours,
 * which the terminal's own colour scheme decides), or exact red, green and blue.
 */
export type Color = number | { r: number; g: number; b: number };

/** What a theme gives a colour to. */
export interface ThemeColors {
  /** Brand colour: the assistant, the prompt, headings. */
  accent: Color;
  /** Tool calls. */
  tool: Color;
  /** Code inside text, and code blocks in a language that is not highlighted. */
  code: Color;
  /** Links. */
  link: Color;
  /** Background of the added lines of a change. The text on it is black or white, whichever reads better. */
  added: Color;
  /** Background of the removed lines of a change. */
  removed: Color;
  /** Background of the bar that shows what the user wrote. */
  message: Color;
  // Syntax highlighting of code blocks.
  keyword: Color;
  string: Color;
  number: Color;
  comment: Color;
  function: Color;
  variable: Color;
  key: Color;
  meta: Color;
  /** Added and removed lines of a diff that is shown as a code block. */
  addedText: Color;
  removedText: Color;
}

export type ColorRole = keyof ThemeColors;

const DARK: ThemeColors = {
  accent: 141,
  tool: 80,
  code: 180,
  link: 75,
  added: 22,
  removed: 52,
  message: 237,
  keyword: 176,
  string: 114,
  number: 215,
  comment: 245,
  function: 75,
  variable: 80,
  key: 75,
  meta: 80,
  addedText: 114,
  removedText: 203,
};

const LIGHT: ThemeColors = {
  accent: 92,
  tool: 30,
  code: 130,
  link: 26,
  added: 194,
  removed: 224,
  message: 254,
  keyword: 127,
  string: 28,
  number: 166,
  comment: 244,
  function: 26,
  variable: 30,
  key: 26,
  meta: 30,
  addedText: 28,
  removedText: 160,
};

/** The colours of the built-in themes. The daltonized ones show added and removed as blue and orange, never as green and red. */
const BUILT_IN: Record<string, ThemeColors> = {
  dark: DARK,
  light: LIGHT,
  'dark-daltonized': { ...DARK, added: 24, removed: 94, string: 117, function: 69, key: 69, number: 222, addedText: 75, removedText: 208 },
  'light-daltonized': { ...LIGHT, added: 153, removed: 223, string: 31, number: 130, addedText: 26, removedText: 166 },
  'dark-ansi': {
    accent: 13,
    tool: 14,
    code: 3,
    link: 12,
    added: 2,
    removed: 1,
    message: 8,
    keyword: 5,
    string: 2,
    number: 3,
    comment: 8,
    function: 12,
    variable: 6,
    key: 12,
    meta: 6,
    addedText: 2,
    removedText: 1,
  },
  'light-ansi': {
    accent: 5,
    tool: 6,
    code: 3,
    link: 4,
    added: 10,
    removed: 9,
    message: 7,
    keyword: 5,
    string: 2,
    number: 1,
    comment: 8,
    function: 4,
    variable: 6,
    key: 4,
    meta: 6,
    addedText: 2,
    removedText: 1,
  },
};

/** True for the name of something a theme gives a colour to. */
const isRole = (key: string): key is ColorRole => Object.hasOwn(DARK, key);
const ROLES: ColorRole[] = Object.keys(DARK).filter(isRole);
const themes = new Map<string, ThemeColors>(Object.entries(BUILT_IN));
let activeName = 'dark';
/** The colours in force. Everything below reads them when it is called, so a switch takes effect at once. */
let active: ThemeColors = DARK;

// ---------------------------------------------------------------------------------------------
// Colours and the codes that set them.

const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
/** The usual red, green and blue of the 16 ANSI colours; a terminal's colour scheme may differ. */
const ANSI_RGB: Array<[number, number, number]> = [
  [0, 0, 0],
  [205, 0, 0],
  [0, 205, 0],
  [205, 205, 0],
  [0, 0, 238],
  [205, 0, 205],
  [0, 205, 205],
  [229, 229, 229],
  [127, 127, 127],
  [255, 0, 0],
  [0, 255, 0],
  [255, 255, 0],
  [92, 92, 255],
  [255, 0, 255],
  [0, 255, 255],
  [255, 255, 255],
];
/** The six levels of red, green and blue in the colour cube of the 256 codes (16 to 231). */
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

/**
 * Reads a colour as a theme file gives it: "#rrggbb" (or "#rgb"), a number from 0 to 255, or the
 * name of an ANSI colour such as "red", "bright blue" or "gray". Undefined when it is none of these.
 */
export function parseColor(value: unknown): Color | undefined {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 255 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex;
    return { r: parseInt(full.slice(0, 2), 16), g: parseInt(full.slice(2, 4), 16), b: parseInt(full.slice(4, 6), 16) };
  }
  if (/^\d{1,3}$/.test(text)) return parseColor(Number(text));
  const name = text.replace(/[\s_-]/g, '').replace(/^ansi:?/, '');
  if (name === 'gray' || name === 'grey') return 8;
  const bright = name.startsWith('bright');
  const index = ANSI_NAMES.indexOf(bright ? name.slice(6) : name);
  return index < 0 ? undefined : index + (bright ? 8 : 0);
}

/** The red, green and blue of one of the 256 codes. */
export function rgbOf(code: number): { r: number; g: number; b: number } {
  if (code < 16) {
    const [r, g, b] = ANSI_RGB[code]!;
    return { r, g, b };
  }
  if (code >= 232) {
    const level = 8 + (code - 232) * 10;
    return { r: level, g: level, b: level };
  }
  const index = code - 16;
  return { r: CUBE_LEVELS[Math.floor(index / 36)]!, g: CUBE_LEVELS[Math.floor(index / 6) % 6]!, b: CUBE_LEVELS[index % 6]! };
}

/** The code among the 240 fixed ones (colour cube and greys) that comes closest to a colour. */
export function nearest256({ r, g, b }: { r: number; g: number; b: number }): number {
  const nearestLevel = (value: number) =>
    CUBE_LEVELS.reduce((best, level, i) => (Math.abs(level - value) < Math.abs(CUBE_LEVELS[best]! - value) ? i : best), 0);
  const distance = (code: number) => {
    const other = rgbOf(code);
    return (other.r - r) ** 2 + (other.g - g) ** 2 + (other.b - b) ** 2;
  };
  const inCube = 16 + 36 * nearestLevel(r) + 6 * nearestLevel(g) + nearestLevel(b);
  const grey = 232 + Math.min(23, Math.max(0, Math.round(((r + g + b) / 3 - 8) / 10)));
  return distance(grey) < distance(inCube) ? grey : inCube;
}

/** True when the terminal says that it shows any red, green and blue, not only the 256 codes. */
function truecolor(): boolean {
  return /^(truecolor|24bit)$/i.test(process.env.COLORTERM ?? '');
}

/**
 * The parameters of the escape code that sets a colour, e.g. "38;5;141". Exact colours are written
 * as such where the terminal shows them (COLORTERM), otherwise as the nearest of the 256 codes;
 * the ANSI colours are written the old way, which every terminal understands.
 */
export function colorCode(color: Color, background = false): string {
  let code = color;
  if (typeof code !== 'number') {
    if (truecolor()) return `${background ? 48 : 38};2;${code.r};${code.g};${code.b}`;
    code = nearest256(code);
  }
  if (code < 8) return String((background ? 40 : 30) + code);
  if (code < 16) return String((background ? 100 : 90) + code - 8);
  return `${background ? 48 : 38};5;${code}`;
}

/** Black or white, whichever reads better on a background; for an ANSI background an ANSI colour. */
function textOn(background: Color): Color {
  const { r, g, b } = typeof background === 'number' ? rgbOf(background) : background;
  const linear = (value: number) => (value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  // The point where black and white text contrast equally with the background.
  const dark = luminance < 0.179;
  if (typeof background === 'number' && background < 16) return dark ? 15 : 0;
  return dark ? 255 : 16;
}

/** The code parameters for the text colour of what a theme colours, e.g. `colorOf('accent')` is "38;5;141". */
export function colorOf(role: ColorRole): string {
  return colorCode(active[role]);
}

/** The code parameters for `role` as a background. */
export function backgroundOf(role: ColorRole): string {
  return colorCode(active[role], true);
}

/** The code parameters for text that reads well on the background `role`. */
export function contrastOf(role: ColorRole): string {
  return colorCode(textOn(active[role]));
}

/** What the syntax highlighter tells apart. */
export type SyntaxKind = 'keyword' | 'string' | 'number' | 'comment' | 'function' | 'variable' | 'key' | 'added' | 'removed' | 'meta';

/** The code parameters for a piece of highlighted code. */
export function syntaxCode(kind: SyntaxKind): string {
  return colorOf(kind === 'added' ? 'addedText' : kind === 'removed' ? 'removedText' : kind);
}

const paint = (open: string, close: string, text: string) => (COLOR && text ? `\x1b[${open}m${text}\x1b[${close}m` : text);

/**
 * The colours of the theme in use as codes from 0 to 255, for callers that write "38;5;…" themselves.
 * An exact colour is given as the nearest code.
 */
export const PALETTE: { readonly accent: number; readonly tool: number; readonly code: number; readonly link: number } = {
  get accent() {
    return codeOf('accent');
  },
  get tool() {
    return codeOf('tool');
  },
  get code() {
    return codeOf('code');
  },
  get link() {
    return codeOf('link');
  },
};

function codeOf(role: ColorRole): number {
  const color = active[role];
  return typeof color === 'number' ? color : nearest256(color);
}

export const theme = {
  /** Brand color: the assistant, the prompt, headings. */
  accent: (text: string) => paint(colorOf('accent'), '39', text),
  /** Tool calls. */
  tool: (text: string) => paint(colorOf('tool'), '39', text),
  /** Added and removed lines in a diff: a background, and a text colour that reads well on it. */
  added: (text: string) => paint(`${backgroundOf('added')};${contrastOf('added')}`, '0', text),
  removed: (text: string) => paint(`${backgroundOf('removed')};${contrastOf('removed')}`, '0', text),
};

/** The colours a session can give its prompt, to tell several sessions apart. */
export const PROMPT_COLORS = ['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'cyan'] as const;

const PROMPT_CODES: Record<string, [code: number, ansi: number]> = {
  red: [203, 9],
  blue: [75, 12],
  green: [114, 10],
  yellow: [221, 11],
  purple: [141, 5],
  orange: [208, 3],
  pink: [212, 13],
  cyan: [80, 14],
};

/**
 * Colours text in one of `PROMPT_COLORS`; with another name, or none, in the accent colour.
 * A theme of ANSI colours gets the nearest ANSI colour.
 */
export function promptPaint(name: string | undefined): (text: string) => string {
  const codes = name ? PROMPT_CODES[name] : undefined;
  if (!codes) return theme.accent;
  return (text) => paint(colorCode(usesOnlyAnsi() ? codes[1] : codes[0]), '39', text);
}

/** True for a theme whose colours are all ANSI colours. */
function usesOnlyAnsi(): boolean {
  return ROLES.every((role) => {
    const color = active[role];
    return typeof color === 'number' && color < 16;
  });
}

// ---------------------------------------------------------------------------------------------
// Choosing and adding themes.

/** The names of the colour themes there are, built in and added. */
export function themeNames(): string[] {
  return [...themes.keys()];
}

/** The theme in use. */
export function currentTheme(): string {
  return activeName;
}

/** "light" when the terminal says that its background is light (COLORFGBG, as "text;background"), otherwise "dark". */
export function detectBackground(env: NodeJS.ProcessEnv = process.env): 'dark' | 'light' {
  const background = Number((env.COLORFGBG ?? '').split(';').pop() || NaN);
  // Of the ANSI colours, white and the bright ones are light backgrounds; bright black (8) is a dark one.
  return background === 7 || (background >= 9 && background <= 15) ? 'light' : 'dark';
}

/**
 * Switches the colours. "auto" picks dark or light by the background of the terminal.
 * False when there is no theme of that name.
 */
export function setTheme(name: string): boolean {
  const chosen = name === 'auto' ? detectBackground() : name;
  const colors = themes.get(chosen);
  if (!colors) return false;
  activeName = chosen;
  active = colors;
  return true;
}

/**
 * Makes the themes in a folder known: one JSON file per theme, such as
 * `{ "name": "ocean", "base": "dark", "colors": { "accent": "#3388ff", "tool": 80, "link": "bright blue" } }`.
 * `base` is the theme whose colours apply where the file names none (default "dark"); without a name
 * the file name is used. Returns the problems found; a theme is added with what could be read.
 */
export function addThemes(dir: string): string[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((file) => file.toLowerCase().endsWith('.json')).sort();
  } catch {
    return []; // no such folder: no themes of one's own
  }
  const problems: string[] = [];
  for (const file of files) {
    const problem = (text: string) => problems.push(`${file}: ${text}`);
    let source: unknown;
    try {
      source = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch (err) {
      problem(`cannot be read as JSON (${errorMessage(err)})`);
      continue;
    }
    if (typeof source !== 'object' || source === null || Array.isArray(source)) {
      problem('a theme is an object with "name", "base" and "colors"');
      continue;
    }
    // An object read from JSON, as checked just above: its fields are not known yet.
    const { name: givenName, base: givenBase, colors: givenColors, ...unknown } = source as Record<string, unknown>;
    for (const key of Object.keys(unknown)) problem(`unknown key "${key}"`);

    let name = basename(file).slice(0, -'.json'.length);
    if (typeof givenName === 'string' && givenName.trim()) name = givenName.trim();
    else if (givenName !== undefined) problem('"name" must be text; the file name is used');
    if (name === 'auto' || Object.hasOwn(BUILT_IN, name)) {
      problem(`the name "${name}" is taken by a built-in theme`);
      continue;
    }

    const named = typeof givenBase === 'string' ? themes.get(givenBase) : undefined;
    const base = named ?? DARK;
    if (!named && givenBase !== undefined) problem(`unknown base ${JSON.stringify(givenBase)}; "dark" is used. There are: ${themeNames().join(', ')}`);

    const colors: ThemeColors = { ...base };
    if (typeof givenColors === 'object' && givenColors !== null && !Array.isArray(givenColors)) {
      for (const [key, value] of Object.entries(givenColors)) {
        const color = parseColor(value);
        if (!isRole(key)) problem(`unknown colour "${key}". There are: ${ROLES.join(', ')}`);
        else if (color === undefined) problem(`"${key}": ${JSON.stringify(value)} is not a colour. Use "#rrggbb", a number from 0 to 255, or an ANSI name such as "red" or "bright blue"`);
        else colors[key] = color;
      }
    } else if (givenColors !== undefined) problem('"colors" must be an object');

    themes.set(name, colors);
    if (name === activeName) active = colors; // a theme in use was read again
  }
  return problems;
}

/** The symbols the terminal output is drawn with. */
export interface Glyphs {
  prompt: string;
  more: string;
  bullet: string;
  dot: string;
  corner: string;
  line: string;
  bar: string;
  quote: string;
  /** The corners of a frame: top left, top right, bottom left, bottom right. */
  box: readonly [string, string, string, string];
  spinner: readonly string[];
  done: string;
  doing: string;
  todo: string;
}

const UNICODE_GLYPHS: Glyphs = {
  prompt: '❯',
  more: '·',
  bullet: '●',
  dot: '•',
  corner: '└',
  line: '─',
  bar: '│',
  quote: '▎',
  box: ['╭', '╮', '╰', '╯'],
  spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
  done: '✔',
  doing: '◼',
  todo: '◻',
};

/** For consoles that lack many symbols: what they have. */
const PLAIN_GLYPHS: Glyphs = {
  prompt: '>',
  more: '.',
  bullet: '•',
  dot: '-',
  corner: '└',
  line: '─',
  bar: '│',
  quote: '│',
  box: ['┌', '┐', '└', '┘'],
  spinner: ['|', '/', '-', '\\'],
  done: '[x]',
  doing: '[>]',
  todo: '[ ]',
};

/** True when the terminal can show the full set of symbols: legacy Windows consoles cannot, modern terminals announce themselves. */
export function showsUnicode(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  return platform === 'win32' ? Boolean(env.WT_SESSION || env.TERM_PROGRAM) : env.TERM !== 'linux';
}

/** The symbols for a terminal that does or does not show the full set. */
export function glyphsFor(unicode: boolean): Glyphs {
  return unicode ? UNICODE_GLYPHS : PLAIN_GLYPHS;
}

export const GLYPH: Glyphs = glyphsFor(showsUnicode(process.platform, process.env));
