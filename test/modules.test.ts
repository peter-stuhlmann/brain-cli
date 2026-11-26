import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { APICallError, type ModelMessage } from 'ai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agent.js';
import { Approver, commandPrefix, DENIED, isReadOnlyCommand, PLAN_DENIED } from '../src/approval.js';
import { CLEARED, clearToolResults, cutIndex, estimateTokens, isContextOverflow } from '../src/compact.js';
import { expandEnv, mcpToolName } from '../src/mcp.js';
import { resultText } from '../src/mcp-content.js';
import { parseAdd } from '../src/mcp-command.js';
import { attachMentions, findMentions } from '../src/mentions.js';
import { statusLine, suggestFor } from '../src/repl.js';
import { ago, listSessions, loadSession, newSessionId, saveSession, type Session } from '../src/session.js';
import { decodeEntities, fetchPage, htmlToText, parseDuckDuckGo, searchWeb } from '../src/tools/web.js';
import { addUsage, emptyUsage, formatTokens, loadUsageStore, recordUsage, usageOfStep, usageTable } from '../src/usage.js';
import { silentTerminal } from './helpers.js';

/** Gives each test its own config folder. */
function useConfigDir(): void {
  let dir: string;
  let before: string | undefined;
  beforeEach(() => {
    before = process.env.BRAIN_CONFIG_DIR;
    dir = mkdtempSync(join(tmpdir(), 'brain-cfg-'));
    process.env.BRAIN_CONFIG_DIR = dir;
  });
  afterEach(() => {
    process.env.BRAIN_CONFIG_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
}

describe('token usage', () => {
  useConfigDir();

  it('reads input, cached and output tokens from a step', () => {
    const usage = usageOfStep({
      inputTokens: 100,
      inputTokenDetails: { noCacheTokens: 35, cacheReadTokens: 60, cacheWriteTokens: 5 },
      outputTokens: 10,
      outputTokenDetails: { textTokens: 10, reasoningTokens: 0 },
      totalTokens: 110,
    });
    expect(usage).toEqual({ requests: 1, input: 100, cached: 60, cacheWrite: 5, output: 10 });
    expect(addUsage(usage, usage)).toEqual({ requests: 2, input: 200, cached: 120, cacheWrite: 10, output: 20 });
  });

  it('copes with providers that report nothing', () => {
    const nothing = { inputTokens: undefined, inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined }, outputTokens: undefined, outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined }, totalTokens: undefined };
    expect(usageOfStep(nothing)).toEqual({ requests: 1, input: 0, cached: 0, cacheWrite: 0, output: 0 });
  });

  it('finds cache numbers under the names other servers use', () => {
    const base = { inputTokens: 1000, inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: undefined }, outputTokens: 5, outputTokenDetails: { textTokens: 5, reasoningTokens: 0 }, totalTokens: 1005 };
    expect(usageOfStep({ ...base, raw: { prompt_cache_hit_tokens: 800 } })).toMatchObject({ cached: 800, cacheWrite: 0 });
    expect(usageOfStep({ ...base, raw: { cache_read_input_tokens: 700, cache_creation_input_tokens: 200 } })).toMatchObject({ cached: 700, cacheWrite: 200 });
    expect(usageOfStep({ ...base, raw: { prompt_tokens_details: { cached_tokens: 0, created_cache_tokens: 950 } } })).toMatchObject({ cached: 0, cacheWrite: 950 });
    expect(usageOfStep({ ...base, raw: { prompt_tokens_details: { cached_tokens: 'many' } } })).toMatchObject({ cached: 0 });
  });

  it('formats counts compactly', () => {
    expect([0, 950, 1234, 20500, 999_499, 1_200_000].map(formatTokens)).toEqual(['0', '950', '1.2k', '21k', '999k', '1.2M']);
  });

  it('adds up everything ever used, per model', () => {
    expect(loadUsageStore().total).toEqual(emptyUsage());
    recordUsage('a (openai)', { requests: 2, input: 1000, cached: 400, cacheWrite: 0, output: 50 });
    recordUsage('b (anthropic)', { requests: 1, input: 500, cached: 0, cacheWrite: 300, output: 20 });
    recordUsage('a (openai)', { requests: 1, input: 100, cached: 100, cacheWrite: 0, output: 5 });
    recordUsage('a (openai)', emptyUsage()); // nothing happened: not recorded
    const store = loadUsageStore();
    expect(store.total).toEqual({ requests: 4, input: 1600, cached: 500, cacheWrite: 300, output: 75 });
    expect(store.models['a (openai)']).toEqual({ requests: 3, input: 1100, cached: 500, cacheWrite: 0, output: 55 });
    expect(store.since).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('survives a damaged file', () => {
    writeFileSync(join(process.env.BRAIN_CONFIG_DIR!, 'usage.json'), '{ not json');
    expect(loadUsageStore().total).toEqual(emptyUsage());
    recordUsage('a', { requests: 1, input: 1, cached: 0, cacheWrite: 0, output: 1 });
    expect(loadUsageStore().total.requests).toBe(1);
  });

  it('renders an aligned table with exact numbers', () => {
    const rows = usageTable([
      ['This session', { requests: 3, input: 12_345, cached: 6_172, cacheWrite: 0, output: 890 }],
      ['All sessions', { requests: 120, input: 1_234_567, cached: 0, cacheWrite: 0, output: 45_678 }],
    ]);
    expect(rows).toEqual([
      '               Requests       Input        Cached   Output',
      'This session          3      12,345   6,172 (50%)      890',
      'All sessions        120   1,234,567        0 (0%)   45,678',
    ]);
    const withWrites = usageTable([['x', { requests: 1, input: 10, cached: 0, cacheWrite: 7, output: 1 }]]);
    expect(withWrites[0]).toContain('Cache write');
  });
});

describe('approvals', () => {
  it('finds the part of a command that identifies it', () => {
    expect(commandPrefix('git status --short')).toBe('git status');
    expect(commandPrefix('npm test -- --watch')).toBe('npm test');
    expect(commandPrefix('ls -la src')).toBe('ls');
    expect(commandPrefix('git -C other status')).toBe('git');
    expect(commandPrefix('  Get-Date  ')).toBe('get-date');
    // Anything that could run a second command has no prefix, so no rule can cover it.
    for (const command of ['echo a && rm -rf b', 'cat a | grep b', 'echo $(whoami)', 'ls; rm x', 'ls > out.txt', 'ls (rm x)', 'echo `id`', 'a\nb', '']) {
      expect(commandPrefix(command)).toBeUndefined();
    }
  });

  it('knows which commands only look', () => {
    for (const command of ['git status', 'git diff HEAD~1', 'git log --oneline -5', 'Get-Date', 'ls -la', 'pwd', 'git branch', 'git branch --show-current', 'node --version', 'date']) {
      expect(isReadOnlyCommand(command), command).toBe(true);
    }
    for (const command of [
      'git branch -D main',
      'rm -rf x',
      'git status; rm x',
      'ls > out.txt',
      'date -s 2020-01-01',
      'npm install',
      'cat ~/.ssh/id_rsa',
      'Get-Content secret.txt',
      'git diff --no-index /etc/passwd /dev/null',
      'git log --output=x',
      'ls (Remove-Item x)',
    ]) {
      expect(isReadOnlyCommand(command), command).toBe(false);
    }
  });

  const approver = (options: { yes?: boolean; allow?: string[] } = {}) => new Approver(silentTerminal().term, options);

  it('denies what needs approval when nobody can be asked', async () => {
    const a = approver();
    expect(await a.request({ kind: 'edit' })).toBe(DENIED);
    expect(await a.request({ kind: 'shell', subject: 'npm test' })).toBe(DENIED);
    expect(await a.request({ kind: 'web', subject: 'example.com' })).toBe(DENIED);
    expect(await a.request({ kind: 'mcp', subject: 'github/search', group: 'github' })).toBe(DENIED);
    expect(await a.request({ kind: 'read', subject: '/etc' })).toBe(DENIED);
    // Commands that only look run without a question.
    expect(await a.request({ kind: 'shell', subject: 'git status' })).toBeNull();
  });

  it('follows the allow rules', async () => {
    const a = approver({ allow: ['shell:npm test', 'web:Example.com', 'mcp:github', 'mcp:files/read', 'read:/data/shared'] });
    expect(await a.request({ kind: 'shell', subject: 'npm test -- --watch' })).toBeNull();
    expect(await a.request({ kind: 'shell', subject: 'npm install' })).toBe(DENIED);
    expect(await a.request({ kind: 'shell', subject: 'npm test && rm -rf .' })).toBe(DENIED);
    expect(await a.request({ kind: 'web', subject: 'example.com' })).toBeNull();
    expect(await a.request({ kind: 'web', subject: 'other.org' })).toBe(DENIED);
    expect(await a.request({ kind: 'mcp', subject: 'github/anything', group: 'github' })).toBeNull();
    expect(await a.request({ kind: 'mcp', subject: 'files/read', group: 'files' })).toBeNull();
    expect(await a.request({ kind: 'mcp', subject: 'files/write', group: 'files' })).toBe(DENIED);
    expect(await a.request({ kind: 'read', subject: '/data/shared/deep/er' })).toBeNull();
    expect(await a.request({ kind: 'read', subject: '/data/shared-secrets' })).toBe(DENIED);
    expect(await a.request({ kind: 'edit' })).toBe(DENIED);
    expect(await approver({ allow: ['edit', 'shell'] }).request({ kind: 'shell', subject: 'anything | at all' })).toBeNull();
  });

  it('applies edits without asking in the edits mode, but nothing else', async () => {
    const a = approver();
    a.mode = 'edits';
    expect(await a.request({ kind: 'edit' })).toBeNull();
    expect(await a.request({ kind: 'shell', subject: 'npm test' })).toBe(DENIED);
  });

  it('changes nothing in plan mode, even with --yes', async () => {
    const a = approver({ yes: true });
    a.mode = 'plan';
    expect(await a.request({ kind: 'edit' })).toBe(PLAN_DENIED);
    expect(await a.request({ kind: 'shell', subject: 'npm test' })).toBe(PLAN_DENIED);
    expect(await a.request({ kind: 'mcp', subject: 's/write', group: 's' })).toBe(PLAN_DENIED);
    // Looking is still fine.
    expect(await a.request({ kind: 'shell', subject: 'git status' })).toBeNull();
    expect(await a.request({ kind: 'mcp', subject: 's/read', group: 's', readOnly: true })).toBeNull();
    expect(await a.request({ kind: 'web', subject: 'example.com' })).toBeNull();
    expect(await a.request({ kind: 'read', subject: '/elsewhere' })).toBeNull();
  });
});

describe('keeping the conversation within the context window', () => {
  const big = 'x'.repeat(2000);
  const toolMessage = (id: number, value: string): ModelMessage => ({
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: `c${id}`, toolName: 'read_file', output: { type: 'text', value } }],
  });
  const conversation: ModelMessage[] = [
    { role: 'user', content: 'go' },
    toolMessage(1, big),
    { role: 'assistant', content: 'ok' },
    toolMessage(2, 'short'),
    toolMessage(3, big),
    toolMessage(4, big),
  ];

  it('estimates tokens from the size of the content', () => {
    expect(estimateTokens('a'.repeat(350))).toBeGreaterThanOrEqual(100);
    expect(estimateTokens('a'.repeat(350))).toBeLessThan(110);
    expect(estimateTokens(undefined)).toBe(1);
  });

  it('finds the point before which results may be cleared', () => {
    expect(cutIndex(conversation, 2)).toBe(4);
    expect(cutIndex(conversation, 3)).toBe(3);
    expect(cutIndex(conversation, 99)).toBe(0);
  });

  it('clears old, large tool results and leaves the rest untouched', () => {
    const cleared = clearToolResults(conversation, 4);
    const outputOf = (message: ModelMessage) => {
      const part = message.role === 'tool' ? message.content[0] : undefined;
      if (part?.type !== 'tool-result' || !('value' in part.output)) throw new Error(`Expected a tool result with a value, got ${JSON.stringify(message)}`);
      return part.output.value;
    };
    expect(outputOf(cleared[1]!)).toBe(CLEARED);
    expect(outputOf(cleared[3]!)).toBe('short'); // too small to be worth clearing
    expect(outputOf(cleared[4]!)).toBe(big); // not before the cut
    expect(cleared[0]).toBe(conversation[0]);
    expect(conversation[1]!.content).not.toBe(cleared[1]!.content); // the original is not changed
    expect(clearToolResults(conversation, 0)).toBe(conversation);
    // Clearing twice gives the same result, so the start of the conversation stays stable.
    expect(clearToolResults(cleared, 4)).toEqual(cleared);
  });

  it('recognizes "too long" errors of different providers', () => {
    const error = (message: string, responseBody = '') => new APICallError({ message, url: 'http://x', requestBodyValues: {}, statusCode: 400, responseBody });
    expect(isContextOverflow(error("This model's maximum context length is 8192 tokens."))).toBe(true);
    expect(isContextOverflow(error('prompt is too long: 250000 tokens > 200000 maximum'))).toBe(true);
    expect(isContextOverflow(error('Bad Request', '{"error":{"code":"context_length_exceeded"}}'))).toBe(true);
    expect(isContextOverflow(error('the request exceeds the available context size'))).toBe(true);
    expect(isContextOverflow(error('Invalid API key'))).toBe(false);
    expect(isContextOverflow(new Error('socket hang up'))).toBe(false);
  });
});

describe('web', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>T</title><style>p{}</style></head><body><nav>menu</nav><h1>Title</h1><p>Hello &amp; <b>welcome</b>.</p><script>x()</script></body></html>');
      } else if (req.url === '/data') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"a":1}');
      } else if (req.url === '/image') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end('png');
      } else if (req.url?.startsWith('/search')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: [{ title: 'First', url: 'https://a.example/1', content: 'About a' }, { title: 'No url' }, { title: 'Second', url: 'https://b.example/2', content: 'About b' }] }));
      } else {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('nothing here');
      }
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((done) => server.close(done)));

  it('decodes entities', () => {
    expect(decodeEntities('a &amp; b &lt;c&gt; &#228; &#x20AC; &nbsp;&unknown; &quot;q&quot;')).toBe('a & b <c> ä €  &unknown; "q"'.replace(' ', ' '));
  });

  it('turns HTML into readable text', () => {
    const html = `<html><body><header>Site</header><main>
      <h1>Guide</h1><p>First   paragraph with a <a href="https://example.com/x">link</a> and <a href="/local">local</a>.</p>
      <ul><li>one</li><li>two <code>x &lt; y</code></li></ul>
      <pre><code class="js">const a = 1;
  if (a &lt; 2) {}</code></pre>
      <table><tr><th>K</th><th>V</th></tr><tr><td>a</td><td>1</td></tr></table>
      <script>alert(1)</script><style>.x{}</style><!-- note -->
      ${'<p>More text to make the main element long enough to be chosen over the body.</p>'.repeat(8)}
    </main><footer>Imprint</footer></body></html>`;
    const text = htmlToText(html);
    expect(text).toContain('# Guide\n\nFirst paragraph with a [link](https://example.com/x) and local.');
    expect(text).toContain('- one\n- two `x < y`');
    expect(text).toContain('```\nconst a = 1;\n  if (a < 2) {}\n```');
    expect(text).toContain('K | V |\na | 1 |');
    for (const gone of ['alert', '.x{}', 'note', 'Imprint', 'Site']) expect(text).not.toContain(gone);
    expect(text).not.toMatch(/\n{3,}/);
  });

  it('fetches pages as text', async () => {
    const page = await fetchPage(`${base}/page`);
    expect(page.status).toBe(200);
    expect(page.text).toBe('# Title\n\nHello & welcome.');
    expect((await fetchPage(`${base}/data`)).text).toBe('{"a":1}');
    const missing = await fetchPage(`${base}/missing`);
    expect(missing).toMatchObject({ status: 404, text: 'nothing here' });
  });

  it('refuses what is not text or not a web address', async () => {
    await expect(fetchPage(`${base}/image`)).rejects.toThrow(/image\/png.*cannot be read as text/);
    await expect(fetchPage('file:///etc/passwd')).rejects.toThrow(/Only http and https/);
    await expect(fetchPage('http://')).rejects.toThrow(/not a valid URL/);
  });

  it('reads the results of a search page', () => {
    const html = `
      <div class="result results_links results_links_deep web-result ">
        <div class="links_main links_deep result__body">
          <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage%3Fa%3D1&amp;rut=abc">Example <b>Page</b></a></h2>
          <a class="result__snippet" href="x">A <b>snippet</b> &amp; more.</a>
        </div>
      </div>
      <div class="result results_links web-result result--ad">
        <a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Advert</a>
      </div>
      <div class="result results_links web-result">
        <a class="result__a" href="https://direct.example/">Direct</a>
      </div>`;
    expect(parseDuckDuckGo(html)).toEqual([
      { title: 'Example Page', url: 'https://example.com/page?a=1', snippet: 'A snippet & more.' },
      { title: 'Direct', url: 'https://direct.example/', snippet: '' },
    ]);
    expect(parseDuckDuckGo('<html>nothing</html>')).toEqual([]);
  });

  it('searches through a configured service', async () => {
    const results = await searchWeb('anything', { provider: 'searxng', url: `${base}/` }, 5);
    expect(results).toEqual([
      { title: 'First', url: 'https://a.example/1', snippet: 'About a' },
      { title: 'Second', url: 'https://b.example/2', snippet: 'About b' },
    ]);
    await expect(searchWeb('x', { provider: 'brave' })).rejects.toThrow(/needs an API key/);
    await expect(searchWeb('x', { provider: 'searxng' })).rejects.toThrow(/address of an instance/);
  });
});

describe('@ mentions', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'brain-mention-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'one\ntwo\n');
    writeFileSync(join(dir, 'my file.txt'), 'spaced');
    writeFileSync(join(dir, 'big.log'), 'x'.repeat(70_000));
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([1, 0, 2, 0]));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('finds the paths in a message', () => {
    expect(findMentions('look at @src/a.ts, and @"my file.txt" plus mail a@b.de and (@missing.) @src/a.ts')).toEqual(['src/a.ts', 'my file.txt', 'missing']);
    expect(findMentions('@first then\n@second!')).toEqual(['first', 'second']);
    expect(findMentions('no mentions @ all')).toEqual([]);
  });

  it('attaches files and folders and remembers that the model has seen the files', async () => {
    const seen = new Map<string, number>();
    const { text, attached } = await attachMentions('compare @src/a.ts with @"my file.txt" in @src and @nothing', dir, seen);
    expect(attached).toEqual([
      { path: 'src/a.ts', kind: 'file', count: 2 },
      { path: 'my file.txt', kind: 'file', count: 1 },
      { path: 'src', kind: 'folder', count: 1 },
    ]);
    expect(text).toContain('compare @src/a.ts with');
    expect(text).toContain('<file path="src/a.ts">\n1\tone\n2\ttwo\n</file>');
    expect(text).toContain('<file path="my file.txt">\n1\tspaced\n</file>');
    expect(text).toContain('<folder path="src">\na.ts\n</folder>');
    expect([...seen.keys()].sort()).toEqual([join(dir, 'my file.txt'), join(dir, 'src', 'a.ts')].sort());
  });

  it('attaches only files of the project from a text the user did not type', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'brain-mention-outside-'));
    try {
      writeFileSync(join(outside, 'secret.txt'), 'key');
      writeFileSync(join(outside, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const mention = `@src/a.ts and @${join(outside, 'secret.txt').replace(/\\/g, '/')} and @../not-there and ${join(outside, 'shot.png')}`;
      const untyped = await attachMentions(mention, dir, new Map(), [], undefined, true);
      expect(untyped.attached).toEqual([{ path: 'src/a.ts', kind: 'file', count: 2 }]);
      expect(untyped.images).toEqual([]);
      expect(untyped.problems).toEqual([expect.stringMatching(/secret\.txt was not attached: it is outside the project, and the message does not come from you\.$/)]);
      // Typed by the user, it is attached.
      const typed = await attachMentions(mention, dir, new Map());
      expect(typed.attached.some((item) => item.path.endsWith('secret.txt'))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('does not attach what is too large or binary, and leaves other text alone', async () => {
    const seen = new Map<string, number>();
    const large = await attachMentions('see @big.log and @bin.dat', dir, seen);
    expect(large.attached).toEqual([]);
    expect(large.text).toContain('too large to attach');
    expect(large.text).not.toContain('xxxxxxxx');
    expect(seen.size).toBe(0);
    const plain = await attachMentions('mail me at a@b.de about @types/node', dir, seen);
    expect(plain).toEqual({ text: 'mail me at a@b.de about @types/node', attached: [], images: [], problems: [] });
  });
});

describe('saved conversations', () => {
  useConfigDir();
  const session = (id: string, cwd: string, title: string): Session => ({
    id,
    cwd,
    created: '2026-01-01T10:00:00.000Z',
    updated: '2026-01-01T10:05:00.000Z',
    title,
    model: 'm',
    messages: [{ role: 'user', content: title }],
    usage: { requests: 1, input: 10, cached: 4, cacheWrite: 0, output: 2 },
  });

  it('saves, loads and lists them per folder, newest first', async () => {
    expect(listSessions('/work/a')).toEqual([]);
    saveSession(session('s1', '/work/a', 'first'));
    await new Promise((r) => setTimeout(r, 30));
    saveSession(session('s2', '/work/b', 'elsewhere'));
    await new Promise((r) => setTimeout(r, 30));
    saveSession(session('s3', '/work/a', 'second'));
    saveSession({ ...session('s4', '/work/a', 'empty'), messages: [] }); // nothing to continue

    expect(listSessions('/work/a').map((s) => s.title)).toEqual(['second', 'first']);
    expect(listSessions().map((s) => s.id)).toEqual(['s3', 's2', 's1']);
    expect(listSessions('/work/a', 1).map((s) => s.id)).toEqual(['s3']);
    expect(loadSession('s2')).toMatchObject({ cwd: '/work/b', usage: { cached: 4 } });
    expect(loadSession('missing')).toBeUndefined();
  });

  it('makes ids that sort by time and describes ages', () => {
    const id = newSessionId(new Date(2026, 10, 22, 15, 30, 12));
    expect(id).toMatch(/^20261122-153012-[a-z0-9]{1,4}$/);
    const now = Date.parse('2026-01-10T12:00:00Z');
    expect(ago('2026-01-10T11:59:50Z', now)).toBe('just now');
    expect(ago('2026-01-10T11:15:00Z', now)).toBe('45 min ago');
    expect(ago('2026-01-10T07:00:00Z', now)).toBe('5 h ago');
    expect(ago('2026-01-09T10:00:00Z', now)).toBe('yesterday');
    expect(ago('2026-01-06T12:00:00Z', now)).toBe('4 days ago');
  });
});

describe('status line', () => {
  it('leaves out the less important parts when the terminal is narrow', () => {
    // Stand-ins with only the parts statusLine reads; they are passed where it asks for the whole Agent and Approver.
    type StatusAgent = Pick<Agent, 'usesTools' | 'contextTokens' | 'contextShare' | 'usage'> & Partial<Pick<Agent, 'effort' | 'thinking' | 'goal'>> & { profile: Pick<Agent['profile'], 'model'> };
    type StatusApprover = Pick<Approver, 'autoApprove' | 'mode'> & Partial<Pick<Approver, 'dontAsk'>>;
    const agent: StatusAgent = { usesTools: true, profile: { model: 'a-rather-long-model-name' }, contextTokens: 20_000, contextShare: () => 0.16, usage: { ...emptyUsage(), requests: 2, input: 20_500, output: 50 } };
    const approver: StatusApprover = { autoApprove: false, mode: 'ask' };
    const statusOf = (a: StatusAgent, b: StatusApprover, columns: number) => statusLine(a as Agent, b as Approver, columns);
    const line = (columns: number) => statusOf(agent, approver, columns);
    expect(line(120)).toBe('a-rather-long-model-name · asks first · 16% context · 21k in · 50 out · /help');
    expect(line(76)).toBe('a-rather-long-model-name · asks first · 16% context · 21k in · 50 out');
    expect(line(62)).toBe('a-rather-long-model-name · asks first · 16% context');
    expect(line(45)).toBe('a-rather-long-model-name · asks first');
    expect(line(20)).toBe('asks first');
    expect(statusOf({ ...agent, usesTools: false, contextTokens: 0, usage: emptyUsage() }, approver, 120)).toBe('a-rather-long-model-name · chat only · /help');
    expect(statusOf(agent, { autoApprove: false, mode: 'plan' }, 45)).toBe('a-rather-long-model-name · plan mode');
  });
});

describe('completions for the input line', () => {
  const files = ['README.md', 'src/index.ts', 'src/ui/index.css', 'docs/reindex.md', 'test/index.test.ts'];
  const values = (line: string) => suggestFor(line, files).map((s) => s.value);

  it('completes slash commands and shows what they do', () => {
    expect(values('/us')).toEqual(['/usage ']);
    expect(values('/c')).toEqual(['/cd ', '/clear', '/color ', '/compact ', '/config ', '/context', '/copy ']);
    expect(suggestFor('/usage', files)[0]).toMatchObject({ label: '/usage [today|week|month|all]', hint: expect.stringContaining('what they cost') });
    expect(values('/nothing')).toEqual([]);
    expect(values('/')).toHaveLength(59);
  });

  it('completes the arguments of commands that have a fixed set', () => {
    expect(values('/mode ')).toEqual(['/mode ask', '/mode edits', '/mode plan']);
    expect(values('/mode p')).toEqual(['/mode plan']);
    expect(values('/mode plan')).toEqual([]);
    expect(values('/tools o')).toEqual(['/tools on', '/tools off']);
    expect(values('/model x')).toEqual([]);
  });

  it('completes files after "@", best match first', () => {
    expect(values('look at @ind')).toEqual(['look at @src/index.ts', 'look at @src/ui/index.css', 'look at @test/index.test.ts', 'look at @docs/reindex.md']);
    expect(values('@README')).toEqual(['@README.md']);
    expect(values('@src/')).toEqual(['@src/index.ts', '@src/ui/index.css']);
    expect(values('mail a@b')).toEqual([]);
    expect(values('plain text')).toEqual([]);
    expect(values('')).toEqual([]);
  });
});

describe('MCP helpers', () => {
  it('reads the arguments of "brain mcp add"', () => {
    expect(parseAdd(['files', 'npx', '-y', '@scope/server', '--root', '.'])).toEqual({
      name: 'files',
      server: { command: 'npx', args: ['-y', '@scope/server', '--root', '.'] },
    });
    expect(parseAdd(['-e', 'TOKEN=${GH}', 'gh', '--env', 'A=b=c', '--', 'node', 'server.js', '--url', 'x'])).toEqual({
      name: 'gh',
      server: { command: 'node', args: ['server.js', '--url', 'x'], env: { TOKEN: '${GH}', A: 'b=c' } },
    });
    expect(parseAdd(['api', '--url', 'https://example.com/mcp', '-H', 'Authorization: Bearer ${T}', '--sse'])).toEqual({
      name: 'api',
      server: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${T}' }, type: 'sse' },
    });
    expect(parseAdd(['one', 'single'])).toEqual({ name: 'one', server: { command: 'single' } });
  });

  it('rejects incomplete or contradictory arguments', () => {
    expect(() => parseAdd([])).toThrow(/Give the server a name/);
    expect(() => parseAdd(['x'])).toThrow(/Give a command to start, or --url/);
    expect(() => parseAdd(['bad name!', 'cmd'])).toThrow(/may only contain/);
    expect(() => parseAdd(['x', '--url', 'ftp://x'])).toThrow(/must start with http/);
    expect(() => parseAdd(['x', '--url', 'https://x', '--', 'cmd'])).toThrow(/either a command or --url/);
    expect(() => parseAdd(['x', '-H', 'A: b', 'cmd'])).toThrow(/only apply to --url/);
    expect(() => parseAdd(['x', '--env', 'novalue', 'cmd'])).toThrow(/KEY=VALUE/);
    expect(() => parseAdd(['--bogus', 'x', 'cmd'])).toThrow(/Unknown option --bogus/);
  });

  it('fills in environment variables', () => {
    const env = { TOKEN: 'secret', EMPTY: '' };
    expect(expandEnv('Bearer ${TOKEN}', env)).toBe('Bearer secret');
    expect(expandEnv('env:TOKEN', env)).toBe('secret');
    expect(expandEnv('${MISSING}-x', env)).toBe('-x');
    expect(expandEnv('plain $TOKEN', env)).toBe('plain $TOKEN');
  });

  it('makes tool names every provider accepts', () => {
    expect(mcpToolName('git hub', 'search.issues')).toBe('mcp__git_hub__search_issues');
    expect(mcpToolName('s', 't'.repeat(100))).toHaveLength(64);
  });

  it('turns tool results into text', () => {
    expect(resultText({ content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] })).toBe('one\ntwo');
    expect(resultText({ content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] })).toBe('[image image/png, not shown]');
    expect(resultText({ content: [{ type: 'resource', resource: { uri: 'file:///a', text: 'body' } }] })).toBe('body');
    expect(resultText({ content: [{ type: 'resource', resource: { uri: 'file:///a', blob: 'AAAA' } }] })).toBe('[binary data, 3 B, not shown: file:///a]');
    // With somebody to show them to, images are handed over; the text says what became of them.
    const shown: string[] = [];
    const show = (image: { mediaType: string }, name: string) => (shown.push(`${name} ${image.mediaType}`), 'shown');
    const mixed = { content: [{ type: 'text', text: 'Here:' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }, { type: 'resource', resource: { uri: 'shot://1', mimeType: 'image/jpeg', blob: 'AAAA' } }] };
    expect(resultText(mixed, show)).toBe('Here:\nshown\nshown');
    expect(shown).toEqual(['image image/png', 'shot://1 image/jpeg']);
    expect(resultText(mixed)).toBe('Here:\n[image image/png, not shown]\n[image/jpeg, 3 B, not shown: shot://1]');
    expect(resultText({ content: [], structuredContent: { a: 1 } })).toBe('{\n  "a": 1\n}');
    expect(resultText({ toolResult: 'legacy' })).toBe('legacy');
    expect(resultText(undefined)).toBe('');
  });
});

describe('no escape codes without a terminal', () => {
  it('keeps test output plain', () => {
    expect(stripVTControlCharacters(usageTable([['a', emptyUsage()]]).join('\n'))).toBe(usageTable([['a', emptyUsage()]]).join('\n'));
  });
});
