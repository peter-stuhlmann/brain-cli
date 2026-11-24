import { describe, expect, it } from 'vitest';
import { canHighlight, tokenize, type HighlightState } from '../src/highlight.js';

/** The pieces of a line as "type:text". */
const pieces = (line: string, language: string, state: HighlightState = {}) => tokenize(line, language, state).map((token) => `${token.type}:${token.text}`);

describe('the syntax highlighter', () => {
  it('knows the languages it colours, and leaves the others plain', () => {
    expect(canHighlight('TypeScript')).toBe(true);
    expect(canHighlight('patch')).toBe(true);
    expect(canHighlight('cobol')).toBe(false);
    expect(pieces('MOVE A TO B', 'cobol')).toEqual(['plain:MOVE A TO B']);
  });

  it('tells the lines of a diff apart', () => {
    expect(['+++ b/x', '+added', '-removed', ' same', '@@ -1 +1 @@'].map((line) => pieces(line, 'diff')[0])).toEqual([
      'meta:+++ b/x',
      'added:+added',
      'removed:-removed',
      'plain: same',
      'meta:@@ -1 +1 @@',
    ]);
  });

  it('finds keywords, calls, numbers, strings and comments', () => {
    expect(pieces('const n = add(1, "a // b"); // sum', 'ts')).toEqual([
      'keyword:const',
      'plain: n = ',
      'function:add',
      'plain:(',
      'number:1',
      'plain:, ',
      'string:"a // b"',
      'plain:); ',
      'comment:// sum',
    ]);
    expect(pieces('url = http://x.y', 'js')).toEqual(['plain:url = http://x.y']);
    expect(pieces("it's", 'js')).toEqual(["plain:it's"]); // a lone apostrophe starts no string
  });

  it('carries comments and strings that span lines into the next line', () => {
    const state: HighlightState = {};
    expect(pieces('x = 1 /* start', 'js', state)).toEqual(['plain:x = ', 'number:1', 'plain: ', 'comment:/* start']);
    expect(pieces('still', 'js', state)).toEqual(['comment:still']);
    expect(pieces('end */ y', 'js', state)).toEqual(['comment:end */', 'plain: y']);
    const python: HighlightState = {};
    expect(pieces('doc = """one', 'python', python)).toEqual(['plain:doc = ', 'string:"""one']);
    expect(pieces('two""" # done', 'python', python)).toEqual(['string:two"""', 'plain: ', 'comment:# done']);
    expect(pieces('s = """all""" + `t`', 'python')).toEqual(['plain:s = ', 'string:"""all"""', 'plain: + `t`']);
  });

  it('knows the variables of shells, keys of JSON and YAML, tags of HTML and words in any case', () => {
    expect(pieces('echo "$HOME" $# a#b # note', 'bash')).toEqual(['plain:echo ', 'string:"$HOME"', 'plain: ', 'variable:$#', 'plain: a#b ', 'comment:# note']);
    expect(pieces('$ alone', 'sh')).toEqual(['plain:$ alone']);
    expect(pieces('  "name": "brain"', 'json')).toEqual(['plain:  ', 'key:"name"', 'plain:: ', 'string:"brain"']);
    expect(pieces('- item', 'yaml')).toEqual(['plain:- item']);
    expect(pieces('  - image: run(x)', 'yaml')).toEqual(['plain:  - ', 'key:image', 'plain:: run(x)']);
    expect(pieces('<div class="a"></div>', 'html')).toEqual(['keyword:<div', 'plain: class=', 'string:"a"', 'plain:>', 'keyword:</div', 'plain:>']);
    expect(pieces('SELECT id FROM t', 'sql')).toEqual(['keyword:SELECT', 'plain: id ', 'keyword:FROM', 'plain: t']);
    expect(pieces("Write-Host 'x'", 'pwsh')).toEqual(['plain:Write-Host ', "string:'x'"]);
    expect(pieces('if (a) {} else', 'PowerShell')).toEqual(['keyword:if', 'plain: (a) {} ', 'keyword:else']);
  });
});
