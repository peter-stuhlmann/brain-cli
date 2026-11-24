import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ConfigError, resolveApiKey, resolveProfile, type Config } from '../src/config.js';
import { applyEdit, globMatcher } from '../src/tools/files.js';
import { GLYPH } from '../src/theme.js';
import { menuLines } from '../src/ui.js';

const config: Config = {
  default: 'local',
  profiles: {
    local: { provider: 'openai-compatible', baseURL: 'http://localhost:11434/v1', model: 'qwen' },
    claude: { provider: 'anthropic', apiKey: 'env:MY_KEY', model: 'claude-sonnet-5-5' },
  },
};

describe('resolveProfile', () => {
  it('uses the default profile', () => {
    expect(resolveProfile(config, {}, {})).toMatchObject({ name: 'local', provider: 'openai-compatible', model: 'qwen' });
  });

  it('prefers option over environment over profile', () => {
    const env = { BRAIN_MODEL: 'from-env', BRAIN_BASE_URL: 'http://env/v1' };
    expect(resolveProfile(config, {}, env)).toMatchObject({ model: 'from-env', baseURL: 'http://env/v1' });
    expect(resolveProfile(config, { model: 'from-flag' }, env)).toMatchObject({ model: 'from-flag', baseURL: 'http://env/v1' });
  });

  it('works ad hoc without any profile', () => {
    const p = resolveProfile({ profiles: {} }, { baseURL: 'http://x/v1', model: 'm' }, {});
    expect(p).toMatchObject({ provider: 'openai-compatible', baseURL: 'http://x/v1', model: 'm' });
    expect(p.name).toBeUndefined();
  });

  it('explains what is missing', () => {
    expect(() => resolveProfile({ profiles: {} }, {}, {})).toThrow(/brain config/);
    expect(() => resolveProfile(config, { profile: 'nope' }, {})).toThrow(/Available: local, claude/);
    expect(() => resolveProfile({ profiles: {} }, { provider: 'openai-compatible', model: 'm' }, {})).toThrow(/base URL/);
    expect(() => resolveProfile({ profiles: {} }, { provider: 'bogus', model: 'm' }, {})).toThrow(ConfigError);
    expect(() => resolveProfile({ profiles: {} }, { provider: 'openai' }, {})).toThrow(/No model/);
  });
});

describe('resolveApiKey', () => {
  it('reads env: references and passes plain keys through', () => {
    expect(resolveApiKey('sk-123', {})).toBe('sk-123');
    expect(resolveApiKey('env:MY_KEY', { MY_KEY: 'secret' })).toBe('secret');
    expect(resolveApiKey(undefined, {})).toBeUndefined();
    expect(() => resolveApiKey('env:MY_KEY', {})).toThrow(/MY_KEY is not set/);
  });
});

describe('globMatcher', () => {
  it('matches file names at any depth when the pattern has no slash', () => {
    const m = globMatcher('*.ts');
    expect(m('a.ts')).toBe(true);
    expect(m('src/deep/a.ts')).toBe(true);
    expect(m('a.tsx')).toBe(false);
  });

  it('supports **, ? and braces', () => {
    const m = globMatcher('src/**/*.{ts,tsx}');
    expect(m('src/a.ts')).toBe(true);
    expect(m('src/x/y/b.tsx')).toBe(true);
    expect(m('lib/a.ts')).toBe(false);
    expect(m('src/a.js')).toBe(false);
    expect(globMatcher('src/?.ts')('src/a.ts')).toBe(true);
    expect(globMatcher('src/*.ts')('src/x/a.ts')).toBe(false);
    expect(globMatcher('a+b.txt')('a+b.txt')).toBe(true);
  });
});

describe('applyEdit', () => {
  it('replaces a unique match', () => {
    expect(applyEdit('one two three', 'two', '2')).toBe('one 2 three');
  });

  it('does not treat $ in the replacement specially', () => {
    expect(applyEdit('price: X', 'X', '$& $1')).toBe('price: $& $1');
  });

  it('rejects missing and ambiguous matches', () => {
    expect(() => applyEdit('abc', 'x', 'y')).toThrow(/not found/);
    expect(() => applyEdit('a a', 'a', 'b')).toThrow(/occurs 2 times/);
    expect(applyEdit('a a', 'a', 'b', true)).toBe('b b');
  });

  it('matches LF input against a CRLF file and keeps CRLF', () => {
    expect(applyEdit('a\r\nb\r\nc\r\n', 'a\nb', 'x\ny')).toBe('x\r\ny\r\nc\r\n');
  });
});

describe('menuLines', () => {
  const choices = [
    { label: 'short', hint: 'a hint' },
    { label: 'much-longer', hint: 'x'.repeat(100) },
    { label: 'plain' },
  ];
  const plain = (selected: number, columns: number) => menuLines(choices, selected, columns).map(stripVTControlCharacters);

  it('marks the selected row and aligns the hints', () => {
    const rows = plain(1, 200);
    expect(rows[0]).toBe('  short        a hint');
    expect(rows[1]!.startsWith(`${GLYPH.prompt} much-longer  xxx`)).toBe(true);
    expect(rows[2]).toBe('  plain');
  });

  it('shortens hints so that no row wraps', () => {
    for (const columns of [30, 40, 80]) {
      for (const row of plain(0, columns)) expect(row.length).toBeLessThan(columns);
    }
    expect(plain(0, 40)[1]!.endsWith('…')).toBe(true);
  });

  it('shortens labels that would fill the row', () => {
    const rows = menuLines([{ label: 'y'.repeat(60) }, { label: 'No' }], 1, 40).map(stripVTControlCharacters);
    expect(rows[0]!.length).toBe(39);
    expect(rows[0]!.endsWith('…')).toBe(true);
    expect(rows[1]).toBe(`${GLYPH.prompt} No`);
  });

  it('drops hints when the terminal is very narrow', () => {
    expect(plain(0, 20)).toEqual([`${GLYPH.prompt} short`, '  much-longer', '  plain']);
  });
});
