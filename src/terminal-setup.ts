import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { errorMessage } from './text.js';

/**
 * Makes Shift+Enter start a new line in terminals that do not tell Shift+Enter and Enter apart.
 *
 * Such a terminal can be told to send Esc followed by Enter for the key, which brain reads as
 * "new line" (it is what Alt+Enter sends). Where the terminal keeps this in a settings file that
 * can be changed safely, the binding is added there, with a copy of the file as it was (".bak").
 * In every other case nothing is written, and the result says what can be added by hand.
 */

/** What Shift+Enter is made to send, Esc and Enter, as it is written in JSON and TOML files. */
const NEWLINE_WRITTEN = '\\u001b\\r';

const ALWAYS = 'Ctrl+J starts a new line in every terminal, and so does a line that ends with \\.';

export interface SetupResult {
  /** What was done, or why nothing needed doing. */
  done: string[];
  /** What could not be done, with what to add by hand. */
  problems: string[];
}

/** Removes comments and commas before a closing bracket, which editors allow in their settings files and JSON does not. */
export function stripJsonComments(text: string): string {
  let out = '';
  let at = 0;
  while (at < text.length) {
    const ch = text[at]!;
    if (ch === '"') {
      const end = endOfString(text, at);
      out += text.slice(at, end);
      at = end;
    } else if (text.startsWith('//', at)) {
      const end = text.indexOf('\n', at);
      at = end < 0 ? text.length : end;
    } else if (text.startsWith('/*', at)) {
      const end = text.indexOf('*/', at + 2);
      at = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      at++;
    }
  }
  return out.replace(/^\uFEFF/, '').replace(/,(\s*[\]}])/g, '$1');
}

/** The position after the string that starts at `start`. */
function endOfString(text: string, start: number): number {
  let at = start + 1;
  while (at < text.length && text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
  return Math.min(text.length, at + 1);
}

/**
 * Adds an entry at the end of the list a settings file consists of, leaving everything else in
 * the file, comments included, as it is. Undefined when the file is not one list, or when the
 * result would not read as the old list plus the entry.
 */
export function appendToJsonList(text: string, entry: string): string | undefined {
  let depth = 0;
  /** Position of the last character inside the list that is neither space nor comment. */
  let last = -1;
  let close = -1;
  let at = 0;
  while (at < text.length) {
    const ch = text[at]!;
    if (text.startsWith('//', at)) {
      const end = text.indexOf('\n', at);
      at = end < 0 ? text.length : end;
      continue;
    }
    if (text.startsWith('/*', at)) {
      const end = text.indexOf('*/', at + 2);
      at = end < 0 ? text.length : end + 2;
      continue;
    }
    if (/\s/.test(ch) || ch === '\uFEFF') {
      at++;
      continue;
    }
    if (close >= 0) return undefined; // something follows the list
    if (depth === 0 && ch !== '[') return undefined; // the file is not a list
    const end = ch === '"' ? endOfString(text, at) : at + 1;
    if (ch === '[' || ch === '{') depth++;
    if (ch === ']' || ch === '}') depth--;
    if (depth === 0) close = at;
    else last = end - 1;
    at = end;
  }
  if (close < 0 || last < 0) return undefined;

  const empty = text[last] === '[';
  const comma = empty || text[last] === ',' ? '' : ',';
  const between = text.slice(last + 1, close).replace(/\s+$/, '');
  const result = `${text.slice(0, last + 1)}${comma}${between}\n${entry}\n${text.slice(close)}`;
  try {
    // Both are lists: the loop above found the text to be one list, and the result is that list with one more entry.
    const before = JSON.parse(stripJsonComments(text)) as unknown[];
    const after = JSON.parse(stripJsonComments(result)) as unknown[];
    const added = JSON.stringify(after.at(-1)) === JSON.stringify(JSON.parse(entry));
    return after.length === before.length + 1 && added ? result : undefined;
  } catch {
    return undefined;
  }
}

/** A folder inside `home` named by the environment, or `fallback`: nothing outside `home` is ever written to. */
function insideHome(home: string, named: string | undefined, fallback: string): string {
  if (!named) return fallback;
  const fromHome = relative(home, named);
  return fromHome && !fromHome.startsWith('..') && !isAbsolute(fromHome) ? named : fallback;
}

/** Where programs keep their settings: %APPDATA% on Windows, "Application Support" on macOS, ~/.config elsewhere. */
function settingsRoot(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform, unixStyleOnMac = false): string {
  if (platform === 'win32') return insideHome(home, env.APPDATA, join(home, 'AppData', 'Roaming'));
  if (platform === 'darwin' && !unixStyleOnMac) return join(home, 'Library', 'Application Support');
  return insideHome(home, env.XDG_CONFIG_HOME, join(home, '.config'));
}

/** Writes a changed settings file, after copying the file as it was to "<name>.bak". */
function writeWithBackup(file: string, text: string): void {
  if (existsSync(file)) copyFileSync(file, `${file}.bak`);
  writeFileSync(file, text);
}

/** Reads a settings file; an empty text when there is none. */
function readSettings(file: string): string {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/** A field of a value read from JSON; undefined where the value is no object. */
function fieldOf(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;
}

/**
 * Adds `entry` to a settings file that is a JSON list of key bindings (comments allowed), unless
 * `has` finds a binding for Shift+Enter there already. `byHand` says what to do where the file
 * cannot be changed; `more` is said after a binding was added.
 */
function addToBindingList(file: string, entry: string, byHand: string, has: (binding: unknown) => boolean, more: string): SetupResult {
  const text = readSettings(file);
  if (!text.trim()) {
    writeWithBackup(file, `[\n${entry}\n]\n`);
    return { done: [`Added Shift+Enter to ${file}.${more}`], problems: [] };
  }
  let bindings: unknown;
  try {
    bindings = JSON.parse(stripJsonComments(text));
  } catch {
    return { done: [], problems: [`${file} could not be read, so it was left alone. ${byHand}`] };
  }
  if (Array.isArray(bindings) && bindings.some(has)) {
    return { done: [`${file} already has a binding for Shift+Enter in the terminal; nothing was changed.`], problems: [] };
  }
  const changed = appendToJsonList(text, entry);
  if (!changed) return { done: [], problems: [`${file} is not a list of key bindings brain can add to, so it was left alone. ${byHand}`] };
  writeWithBackup(file, changed);
  return { done: [`Added Shift+Enter to ${file} (the file as it was: ${file}.bak).${more}`], problems: [] };
}

/** Which editor of the VS Code family a terminal belongs to, by the folder its settings live in. */
function vscodeVariant(env: NodeJS.ProcessEnv): string {
  const hints = [env.VSCODE_GIT_ASKPASS_NODE, env.VSCODE_GIT_ASKPASS_MAIN, env.__CFBundleIdentifier, env.VSCODE_CWD].join(' ').toLowerCase();
  if (env.CURSOR_TRACE_ID || hints.includes('cursor')) return 'Cursor';
  if (hints.includes('windsurf')) return 'Windsurf';
  if (hints.includes('codium')) return 'VSCodium';
  if (hints.includes('insiders') || /insider/i.test(env.TERM_PROGRAM_VERSION ?? '')) return 'Code - Insiders';
  return 'Code';
}

const VSCODE_ENTRY = `    {
        "key": "shift+enter",
        "command": "workbench.action.terminal.sendSequence",
        "args": { "text": "${NEWLINE_WRITTEN}" },
        "when": "terminalFocus"
    }`;

function setupVscode(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): SetupResult {
  const variant = vscodeVariant(env);
  const name = variant === 'Code' ? 'VS Code' : variant === 'Code - Insiders' ? 'VS Code Insiders' : variant;
  const byHand = `In ${name}, run "Preferences: Open Keyboard Shortcuts (JSON)" and add:\n${VSCODE_ENTRY}`;
  // With a remote connection the editor and its settings are on another computer than this terminal.
  if (env.SSH_CONNECTION || env.SSH_TTY || env.WSL_DISTRO_NAME || env.REMOTE_CONTAINERS || env.CODESPACES) {
    return { done: [], problems: [`${name} runs on another computer than this terminal, so its key bindings cannot be changed from here. ${byHand}`] };
  }
  const folder = join(settingsRoot(env, home, platform), variant, 'User');
  const file = join(folder, 'keybindings.json');
  if (!existsSync(folder)) return { done: [], problems: [`The settings folder of ${name} was not found (${folder}). ${byHand}`] };

  const hasShiftEnter = (binding: unknown) => {
    const key = fieldOf(binding, 'key');
    const isShiftEnter = typeof key === 'string' && key.toLowerCase().replace(/\s/g, '') === 'shift+enter';
    return isShiftEnter && (String(fieldOf(binding, 'command')).includes('terminal') || String(fieldOf(binding, 'when') ?? '').includes('terminal'));
  };
  return addToBindingList(file, VSCODE_ENTRY, byHand, hasShiftEnter, ` It works in new terminals of ${name}.`);
}

const ALACRITTY_ENTRY = `[[keyboard.bindings]]
key = "Enter"
mods = "Shift"
chars = "${NEWLINE_WRITTEN}"`;

function setupAlacritty(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): SetupResult {
  const root = settingsRoot(env, home, platform, true);
  const candidates = [join(root, 'alacritty', 'alacritty.toml'), join(home, '.alacritty.toml')];
  const file = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
  const byHand = `Add to ${file}:\n${ALACRITTY_ENTRY}`;
  const oldFormat = [join(root, 'alacritty', 'alacritty.yml'), join(home, '.alacritty.yml')].find((candidate) => existsSync(candidate));
  if (!existsSync(file) && oldFormat) {
    return { done: [], problems: [`Alacritty is set up in the old format (${oldFormat}), which brain does not change. In a new alacritty.toml it would be:\n${ALACRITTY_ENTRY}`] };
  }
  const text = readSettings(file);
  // Each "[[keyboard.bindings]]" block, up to the next heading.
  const blocks = text.split(/^\s*\[/m).filter((block) => /^\[\s*keyboard\s*\.\s*bindings\s*\]\]/.test(block));
  if (blocks.some((block) => /^\s*key\s*=\s*"(enter|return)"/im.test(block) && /^\s*mods\s*=\s*"[^"]*shift[^"]*"/im.test(block))) {
    return { done: [`${file} already has a binding for Shift+Enter; nothing was changed.`], problems: [] };
  }
  // Bindings written as one list, or a whole "keyboard" table on one line, cannot be added to by a block at the end.
  if (/^\s*(keyboard\s*\.\s*)?bindings\s*=/m.test(text) || /^\s*keyboard\s*=/m.test(text)) {
    return { done: [], problems: [`${file} lists its key bindings in one piece, so nothing was added. Add this entry to that list: { key = "Enter", mods = "Shift", chars = "${NEWLINE_WRITTEN}" }`] };
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeWithBackup(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text ? '\n' : ''}${ALACRITTY_ENTRY}\n`);
  } catch (err) {
    return { done: [], problems: [`${file} could not be written (${errorMessage(err)}). ${byHand}`] };
  }
  return { done: [`Added Shift+Enter to ${file}${text ? ` (the file as it was: ${file}.bak)` : ''}. Alacritty reads the file again by itself.`], problems: [] };
}

const ZED_ENTRY = `  {
    "context": "Terminal",
    "bindings": {
      "shift-enter": ["terminal::SendText", "${NEWLINE_WRITTEN}"]
    }
  }`;

function setupZed(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): SetupResult {
  const folder = platform === 'win32' ? join(settingsRoot(env, home, platform), 'Zed') : join(settingsRoot(env, home, platform, true), 'zed');
  const file = join(folder, 'keymap.json');
  const byHand = `In Zed, run "zed: open keymap file" and add:\n${ZED_ENTRY}`;
  if (!existsSync(folder)) return { done: [], problems: [`The settings folder of Zed was not found (${folder}). ${byHand}`] };

  const hasShiftEnter = (block: unknown) => {
    const bindings = fieldOf(block, 'bindings');
    const keys = typeof bindings === 'object' && bindings !== null ? Object.keys(bindings) : [];
    return String(fieldOf(block, 'context') ?? '').includes('Terminal') && keys.some((key) => key.toLowerCase().replace(/\s/g, '') === 'shift-enter');
  };
  return addToBindingList(file, ZED_ENTRY, byHand, hasShiftEnter, '');
}

/** What to set in the terminals that can report Shift+Enter, for where brain does not ask them to. */
const REPORTING_BY_HAND: Record<string, string> = {
  kitty: 'Add to kitty.conf: map shift+enter send_text all \\x1b\\r',
  ghostty: 'Add to the configuration of Ghostty: keybind = shift+enter=text:\\x1b\\r',
  iterm2: 'In Settings, Profiles, Keys, Key Mappings add Shift+Enter with the action "Send Hex Code" and the codes 0x1b 0x0d.',
  wezterm: "{ key = 'Enter', mods = 'SHIFT', action = wezterm.action.SendString '\\x1b\\r' }",
};

/** The terminal a session runs in, as far as its environment tells. */
export function detectTerminal(env: NodeJS.ProcessEnv = process.env): string {
  const program = (env.TERM_PROGRAM ?? '').toLowerCase();
  const term = (env.TERM ?? '').toLowerCase();
  if (program === 'vscode') return 'vscode';
  if (program === 'zed' || env.ZED_TERM) return 'zed';
  if (program === 'iterm.app') return 'iterm2';
  if (program === 'wezterm' || env.WEZTERM_PANE) return 'wezterm';
  if (program === 'ghostty' || term === 'xterm-ghostty') return 'ghostty';
  if (env.KITTY_WINDOW_ID || term === 'xterm-kitty') return 'kitty';
  if (program === 'warpterminal') return 'warp';
  if (program === 'apple_terminal') return 'apple-terminal';
  if (program === 'alacritty' || env.ALACRITTY_WINDOW_ID || env.ALACRITTY_SOCKET || term === 'alacritty') return 'alacritty';
  if (env.WT_SESSION) return 'windows-terminal';
  return 'unknown';
}

/**
 * Sets the terminal of this session up so that Shift+Enter starts a new line, where that needs
 * setting up and can be done safely. Only files below `home` are read or written.
 * `platform` is the operating system, given by tests.
 */
export function terminalSetup(env: NodeJS.ProcessEnv = process.env, home: string = homedir(), platform: NodeJS.Platform = process.platform): SetupResult {
  const sendInput = `{ "command": { "action": "sendInput", "input": "${NEWLINE_WRITTEN}" }, "keys": "shift+enter" }`;
  const terminal = detectTerminal(env);
  switch (terminal) {
    case 'vscode':
      return setupVscode(env, home, platform);
    case 'alacritty':
      return setupAlacritty(env, home, platform);
    case 'zed':
      return setupZed(env, home, platform);
    case 'iterm2':
    case 'ghostty':
    case 'kitty': {
      // These report Shift+Enter once a program asks them to. brain asks when it starts, except where
      // something stands between it and the terminal that may not pass the request on.
      const name = { iterm2: 'iTerm2', ghostty: 'Ghostty', kitty: 'kitty' }[terminal];
      const between = platform === 'win32' ? 'on Windows' : env.TMUX ? 'inside tmux' : env.STY ? 'inside screen' : env.BRAIN_KEY_REPORTING === 'off' ? 'with BRAIN_KEY_REPORTING=off' : '';
      if (between) return { done: [], problems: [`${name} reports Shift+Enter when a program asks for it, but ${between} brain does not ask. ${REPORTING_BY_HAND[terminal]} ${ALWAYS}`] };
      const older = terminal === 'iterm2' ? ` iTerm2 before version 3.5 cannot; there: ${REPORTING_BY_HAND.iterm2}` : '';
      return { done: [`${name} reports Shift+Enter when a program asks for it, and brain asks: nothing needs setting up.${older}`], problems: [] };
    }
    case 'wezterm':
      return { done: [], problems: [`WezTerm reports Shift+Enter only with "config.enable_kitty_keyboard = true" in wezterm.lua, which brain does not change. Add that line, or this key binding: ${REPORTING_BY_HAND.wezterm} ${ALWAYS}`] };
    case 'warp':
      return { done: [], problems: [`Warp has no settings file in which a key can be made to send other keys, so nothing was changed. ${ALWAYS}`] };
    case 'apple-terminal':
      return { done: [], problems: [`Terminal.app cannot tell Shift+Enter apart. Switch on "Use Option as Meta key" (Settings, Profiles, Keyboard): Option+Enter then starts a new line. ${ALWAYS}`] };
    case 'windows-terminal':
      return {
        done: [],
        problems: [`Whether Windows Terminal tells Shift+Enter apart depends on its version, and brain does not change its settings. If Shift+Enter sends the message, open the settings file (Ctrl+Shift+,) and add to "actions":\n  ${sendInput}\n${ALWAYS}`],
      };
    default:
      return { done: [], problems: [`brain does not know how to set this terminal up. If it can be told what a key sends, let Shift+Enter send Esc followed by Enter (${NEWLINE_WRITTEN}). ${ALWAYS}`] };
  }
}
