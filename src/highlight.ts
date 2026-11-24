import { COLOR, syntaxCode } from './theme.js';

/**
 * A small syntax highlighter for code blocks.
 *
 * It works line by line, because code is printed while it streams in, and knows
 * just enough to be useful: comments, strings, numbers, keywords, calls and
 * variables. Languages it does not know are left uncolored.
 */

export type TokenType =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'number'
  | 'comment'
  | 'function'
  | 'variable'
  | 'key'
  | 'added'
  | 'removed'
  | 'meta';

export interface Token {
  type: TokenType;
  text: string;
}

/** What carries over to the next line: a comment or string that is still open. */
export interface HighlightState {
  until?: string;
  kind?: 'comment' | 'string';
}

interface Grammar {
  /** Markers that start a comment running to the end of the line. */
  line: string[];
  /** Opening and closing marker of a comment that can span lines. */
  block?: [string, string];
  /** Characters that quote a string on one line. */
  quotes: string;
  /** Quotes of strings that can span lines. */
  multiline: string[];
  keywords: Set<string>;
  ignoreCase?: boolean;
  /** `$name` is a variable. */
  variables?: boolean;
  /** `name:` or `name =` at the start of a line is a key (YAML, TOML, INI). */
  lineKeys?: boolean;
  /** A string followed by a colon is a key (JSON). */
  stringKeys?: boolean;
  /** `<name` is a tag (HTML, XML). */
  tags?: boolean;
  /** Single quotes hold one character, not a string (C, Java, Rust, Go …). */
  charLiterals?: boolean;
}

const words = (list: string) => new Set(list.split(' '));

const C_LIKE = words(
  'abstract as async await break case catch chan class const continue default defer delete do dyn else enum export extends ' +
    'false final finally fn for from func function go if impl implements import in instanceof interface let loop match mod ' +
    'mut namespace new nil null of override package private protected pub public readonly return self static struct super ' +
    'switch this throw throws trait true try type typeof undefined unsafe use using var void where while yield ' +
    'bool boolean byte char double float int long string',
);
const PYTHON = words(
  'and as assert async await break class continue def del elif else except False finally for from global if import in is ' +
    'lambda None nonlocal not or pass raise return self True try while with yield',
);
const SHELL = words('case do done elif else esac exit export fi for function if in local return then until while');
const POWERSHELL = words(
  'begin break catch continue do else elseif end finally for foreach function if in param process return switch throw try while',
);
const RUBY = words(
  'and begin class def do else elsif end ensure false for if in include module nil not or require rescue return self then ' +
    'true unless until while yield',
);
const SQL = words(
  'all alter and as between by case create default delete desc distinct drop else end exists foreign from group having in ' +
    'index inner insert into is join key left like limit not null offset on or order outer primary references right select ' +
    'set table then union update values view when where asc',
);
const NONE = new Set<string>();

const cLike: Grammar = { line: ['//'], block: ['/*', '*/'], quotes: '"\'', multiline: ['`'], keywords: C_LIKE };
const GRAMMARS: Record<string, Grammar> = {};
const define = (names: string, grammar: Grammar) => {
  for (const name of names.split(' ')) GRAMMARS[name] = grammar;
};
define('js jsx mjs cjs javascript ts tsx typescript dart groovy', cLike);
define('java c h cpp c++ cc hpp cs csharp go golang rust rs swift kotlin kt scala', { ...cLike, charLiterals: true });
define('php', { ...cLike, line: ['//', '#'], variables: true });
define('json jsonc json5', { ...cLike, keywords: words('true false null'), stringKeys: true });
define('css scss less', { line: [], block: ['/*', '*/'], quotes: '"\'', multiline: [], keywords: NONE });
define('python py', { line: ['#'], quotes: '"\'', multiline: ['"""', "'''"], keywords: PYTHON });
define('sh bash zsh shell console dockerfile docker makefile make', { line: ['#'], quotes: '"\'', multiline: [], keywords: SHELL, variables: true });
define('powershell ps1 pwsh', {
  line: ['#'],
  block: ['<#', '#>'],
  quotes: '"\'',
  multiline: [],
  keywords: POWERSHELL,
  ignoreCase: true,
  variables: true,
});
define('ruby rb', { line: ['#'], quotes: '"\'', multiline: [], keywords: RUBY });
define('yaml yml toml ini conf properties env dotenv', {
  line: ['#'],
  quotes: '"\'',
  multiline: [],
  keywords: words('true false null yes no on off'),
  lineKeys: true,
});
define('sql', { line: ['--'], block: ['/*', '*/'], quotes: "'", multiline: [], keywords: SQL, ignoreCase: true });
define('lua', { line: ['--'], quotes: '"\'', multiline: [], keywords: words('and break do else elseif end false for function if in local nil not or repeat return then true until while') });
define('html xml svg vue', { line: [], block: ['<!--', '-->'], quotes: '"\'', multiline: [], keywords: NONE, tags: true });

const isWord = (ch: string | undefined) => ch !== undefined && /[\w$]/.test(ch);

/** Splits one line of code into colored pieces. Joining the pieces always gives the line back. */
export function tokenize(line: string, language: string, state: HighlightState = {}): Token[] {
  const lang = language.toLowerCase();
  if (lang === 'diff' || lang === 'patch') {
    const type: TokenType = /^(\+\+\+|---|@@|diff |index )/.test(line) ? 'meta' : line[0] === '+' ? 'added' : line[0] === '-' ? 'removed' : 'plain';
    return [{ type, text: line }];
  }
  const grammar = GRAMMARS[lang];
  if (!grammar) return [{ type: 'plain', text: line }];

  const tokens: Token[] = [];
  const push = (type: TokenType, text: string) => {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === type) last.text += text;
    else tokens.push({ type, text });
  };

  let i = 0;
  if (grammar.lineKeys && !state.until) {
    const key = /^(\s*(?:-\s+)?)([\w."' -]*[\w"'])(?=\s*[:=])/.exec(line);
    if (key) {
      push('plain', key[1]!);
      push('key', key[2]!);
      i = key[0].length;
    }
  }

  while (i < line.length) {
    if (state.until) {
      const end = line.indexOf(state.until, i);
      const stop = end < 0 ? line.length : end + state.until.length;
      push(state.kind ?? 'comment', line.slice(i, stop));
      if (end >= 0) state.until = undefined;
      i = stop;
      continue;
    }
    const ch = line[i]!;
    const before = line[i - 1];

    if (grammar.block && line.startsWith(grammar.block[0], i)) {
      push('comment', grammar.block[0]);
      i += grammar.block[0].length;
      state.until = grammar.block[1];
      state.kind = 'comment';
      continue;
    }
    // "#" only starts a comment after a space ("$#", "a#b"), "//" not after a colon ("http://").
    const marker = grammar.line.find((m) => line.startsWith(m, i));
    if (marker && (marker === '#' ? before === undefined || /\s/.test(before) : before !== ':')) {
      push('comment', line.slice(i));
      break;
    }
    const multi = grammar.multiline.find((q) => line.startsWith(q, i));
    if (multi) {
      const end = line.indexOf(multi, i + multi.length);
      if (end < 0) {
        push('string', line.slice(i));
        state.until = multi;
        state.kind = 'string';
        break;
      }
      push('string', line.slice(i, end + multi.length));
      i = end + multi.length;
      continue;
    }
    if (grammar.charLiterals && ch === "'") {
      // 'x' is a single character here; a lone quote is something else (a Rust lifetime, say).
      const literal = /^'(?:\\[^']{1,8}|[^'\\])'/.exec(line.slice(i));
      push(literal ? 'string' : 'plain', literal ? literal[0] : ch);
      i += literal ? literal[0].length : 1;
      continue;
    }
    if (grammar.quotes.includes(ch)) {
      let j = i + 1;
      while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
      if (j >= line.length && ch === "'") {
        push('plain', ch); // a lone apostrophe, not a string
        i++;
        continue;
      }
      const text = line.slice(i, Math.min(j + 1, line.length));
      i += text.length;
      push(grammar.stringKeys && /^\s*:/.test(line.slice(i)) ? 'key' : 'string', text);
      continue;
    }
    if (grammar.variables && ch === '$') {
      const variable = /^\$(?:\{[^}]*\}|[A-Za-z_][\w:]*|[0-9?@#*!$-])/.exec(line.slice(i));
      if (variable) {
        push('variable', variable[0]);
        i += variable[0].length;
        continue;
      }
    }
    if (grammar.tags && ch === '<') {
      const tag = /^<\/?[A-Za-z][\w:-]*/.exec(line.slice(i));
      if (tag) {
        push('keyword', tag[0]);
        i += tag[0].length;
        continue;
      }
    }
    if (/[0-9]/.test(ch) && !isWord(before)) {
      const number = /^(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/.exec(line.slice(i))!;
      push('number', number[0]);
      i += number[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch) && !isWord(before)) {
      const word = /^[A-Za-z_]\w*/.exec(line.slice(i))![0];
      i += word.length;
      if (grammar.keywords.has(grammar.ignoreCase ? word.toLowerCase() : word)) push('keyword', word);
      else if (!grammar.lineKeys && line[i] === '(') push('function', word);
      else push('plain', word);
      continue;
    }
    push('plain', ch);
    i++;
  }
  return tokens;
}

/** True when `language` gets colors; otherwise the caller should print the code plainly. */
export function canHighlight(language: string): boolean {
  const lang = language.toLowerCase();
  return lang === 'diff' || lang === 'patch' || lang in GRAMMARS;
}

/** One line of code with terminal colors. */
export function highlightLine(line: string, language: string, state: HighlightState = {}): string {
  const tokens = tokenize(line, language, state);
  if (!COLOR) return tokens.map((token) => token.text).join('');
  // The colours are those of the theme in use (they were a fixed table here before there were themes).
  return tokens.map((token) => (token.type === 'plain' ? token.text : `\x1b[${syntaxCode(token.type)}m${token.text}\x1b[39m`)).join('');
}
