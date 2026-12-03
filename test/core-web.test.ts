import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { decodeEntities, fetchPage, hostOf, htmlToText, parseDuckDuckGo, parseUrl, searchWeb, WebError } from '../src/tools/web.js';

/** Fetching pages (from a server on 127.0.0.1) and searching (with fetch replaced, so nothing leaves the machine). */

let server: Server;
let base = '';
/** What the server answers, by path. */
const pages = new Map<string, { type?: string; body: string | Buffer; status?: number; location?: string }>();
beforeAll(async () => {
  server = createServer((req, res) => {
    const page = pages.get(req.url ?? '') ?? { body: 'missing', status: 404, type: 'text/plain' };
    res.writeHead(page.status ?? 200, { ...(page.type ? { 'content-type': page.type } : {}), ...(page.location ? { location: page.location } : {}) });
    res.end(page.body);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((done) => server.close(done)));
afterEach(() => vi.unstubAllGlobals());

describe('decodeEntities', () => {
  it('decodes named, decimal and hex entities and leaves unknown or invalid ones', () => {
    expect(decodeEntities('&amp; &auml; &#228; &#xE4; &#X41;')).toBe('& ä ä ä A');
    expect(decodeEntities('&bogus; &#0; &#x110000;')).toBe('&bogus; &#0; &#x110000;');
  });
});

describe('htmlToText', () => {
  it('prefers the main content when there is enough of it', () => {
    const long = 'word '.repeat(150);
    expect(htmlToText(`<body><nav>menu</nav><main><p>${long}</p></main></body>`)).toBe(long.trim());
    expect(htmlToText('<body><main>short</main><p>rest</p></body>')).toBe('shortrest');
    expect(htmlToText('no body at all')).toBe('no body at all');
  });

  it('keeps headings, links, lists, tables and code', () => {
    const html =
      '<body><h2>Title</h2><p>See <a href="https://x.org/a">the docs</a> and <a href="/local">here</a><a href="https://x.org/empty"><img></a>.</p>' +
      '<ul><li>one</li><li>two</li></ul><table><tr><td>a</td><td>b</td></tr></table>' +
      '<pre><code>let x = 1;\n  y &lt; 2</code></pre><p>use <code>npm <b>test</b></code><br>next</p><script>evil()</script><!-- note --></body>';
    expect(htmlToText(html)).toBe('## Title\n\nSee [the docs](https://x.org/a) and here.\n\n- one\n- two\n\na | b |\n\n```\nlet x = 1;\n  y < 2\n```\n\nuse `npm test`\nnext');
  });
});

describe('URLs', () => {
  it('takes a URL without a scheme to be https, and names its host', () => {
    expect(parseUrl('example.com/a').href).toBe('https://example.com/a');
    expect(hostOf('http://docs.example.com:8080/x')).toBe('docs.example.com:8080');
    expect(() => parseUrl('http://')).toThrow(new WebError('"http://" is not a valid URL.'));
    expect(hostOf('http://')).toBe('http://');
  });

  it('takes a host with a port and no scheme to be a host, not a scheme', () => {
    expect(parseUrl('localhost:3000/api?q=1').href).toBe('https://localhost:3000/api?q=1');
    expect(hostOf('localhost:3000')).toBe('localhost:3000');
    expect(hostOf('docs.example.com:8443#top')).toBe('docs.example.com:8443');
    // What has a scheme keeps it, also one that cannot be fetched.
    expect(parseUrl('mailto:someone@example.com').protocol).toBe('mailto:');
    expect(parseUrl('http://localhost:3000').href).toBe('http://localhost:3000/');
  });
});

describe('fetchPage', () => {
  it('converts HTML, by its type or by how it starts', async () => {
    pages.set('/html', { type: 'text/html; charset=utf-8', body: '<html><body><p>Hello</p></body></html>' });
    pages.set('/untyped', { body: '<!doctype html><body><h1>Hi</h1></body>' });
    pages.set('/text', { type: 'text/plain', body: '  plain text  ' });
    expect(await fetchPage(`${base}/html`)).toEqual({ url: `${base}/html`, status: 200, contentType: 'text/html; charset=utf-8', text: 'Hello' });
    expect((await fetchPage(`${base}/untyped`)).text).toBe('# Hi');
    expect((await fetchPage(`${base}/text`, new AbortController().signal)).text).toBe('plain text');
    expect((await fetchPage(`${base}/nothing-here`)).status).toBe(404);
  });

  it('refuses what is not http, and content that is no text', async () => {
    await expect(fetchPage('ftp://example.com/x')).rejects.toThrow('Only http and https URLs can be fetched.');
    pages.set('/image', { type: 'image/png', body: Buffer.from([1, 2, 3]) });
    await expect(fetchPage(`${base}/image`)).rejects.toThrow(new WebError('The URL returned image/png, which cannot be read as text.'));
  });

  it('reads no more than five million bytes', async () => {
    pages.set('/huge', { type: 'text/plain', body: 'z'.repeat(6_000_000) });
    const page = await fetchPage(`${base}/huge`);
    expect(page.text.length).toBeGreaterThanOrEqual(5_000_000);
    expect(page.text.length).toBeLessThan(6_000_000);
  });

  it('follows redirects on the same host only: one to another host is named, not fetched', async () => {
    pages.set('/hop1', { status: 302, body: '', location: '/hop2' });
    pages.set('/hop2', { status: 301, body: '', location: `${base}/arrived` });
    pages.set('/arrived', { type: 'text/plain', body: 'here' });
    expect(await fetchPage(`${base}/hop1`)).toEqual({ url: `${base}/arrived`, status: 200, contentType: 'text/plain', text: 'here' });
    pages.set('/unchanged', { status: 304, body: '' });
    expect((await fetchPage(`${base}/unchanged`)).status).toBe(304);

    const elsewhere = base.replace('127.0.0.1', 'localhost');
    pages.set('/away', { status: 302, body: '', location: `${elsewhere}/inside` });
    expect(await fetchPage(`${base}/away`)).toEqual({ url: `${base}/away`, status: 302, contentType: '', text: '', redirect: `${elsewhere}/inside` });

    pages.set('/ftp', { status: 302, body: '', location: 'ftp://example.com/file' });
    await expect(fetchPage(`${base}/ftp`)).rejects.toThrow(new WebError(`${base}/ftp redirects to "ftp://example.com/file", which cannot be fetched.`));
    pages.set('/broken', { status: 302, body: '', location: 'http://' });
    await expect(fetchPage(`${base}/broken`)).rejects.toThrow('which cannot be fetched');
    pages.set('/loop', { status: 302, body: '', location: '/loop' });
    await expect(fetchPage(`${base}/loop`)).rejects.toThrow(new WebError(`${base}/loop redirects more than 10 times.`));
  });

  it('counts "www." as the same host when it follows a redirect', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: URL) => {
      asked.push(url.href);
      return url.host === 'example.com' ? new Response(null, { status: 301, headers: { location: 'https://www.example.com/a' } }) : new Response('ok', { headers: { 'content-type': 'text/plain' } });
    });
    expect((await fetchPage('https://example.com/a')).text).toBe('ok');
    expect(asked).toEqual(['https://example.com/a', 'https://www.example.com/a']);
  });

  it('reads a response without a body as empty', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }));
    expect(await fetchPage('https://example.com/empty')).toEqual({ url: 'https://example.com/empty', status: 204, contentType: '', text: '' });
  });
});

describe('parseDuckDuckGo', () => {
  it('reads results, follows the redirect links and skips ads and broken entries', () => {
    const html = [
      '<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=1">Example <b>A</b></a><a class="result__snippet" href="#">The &amp; snippet</a></div>',
      '<div class="result"><a class="result__a" href="//other.org/b">Other</a></div>',
      '<div class="result"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a></div>',
      '<div class="result"><a class="result__a" href="javascript:void(0)">Bad</a></div>',
      '<div class="result"><span>no link</span></div>',
    ].join('');
    expect(parseDuckDuckGo(html)).toEqual([
      { title: 'Example A', url: 'https://example.com/a', snippet: 'The & snippet' },
      { title: 'Other', url: 'https://other.org/b', snippet: '' },
    ]);
  });
});

describe('searchWeb', () => {
  /** Replaces fetch: records each request and answers with `answer`. */
  const stub = (answer: (url: string) => Response) => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return answer(url);
    });
    return requests;
  };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

  it('asks Brave with the key and cleans the excerpts', async () => {
    const requests = stub(() => json({ web: { results: [{ title: 'T', url: 'https://a', description: '<strong>bold</strong> &amp; more' }, { title: 7 }] } }));
    expect(await searchWeb('a b', { provider: 'brave', apiKey: 'key' }, 3)).toEqual([{ title: 'T', url: 'https://a', snippet: 'bold & more' }]);
    expect(requests[0]!.url).toBe('https://api.search.brave.com/res/v1/web/search?q=a%20b&count=3');
    expect(requests[0]!.init?.headers).toMatchObject({ 'x-subscription-token': 'key' });
    stub(() => json({}));
    expect(await searchWeb('a', { provider: 'brave', apiKey: 'key' })).toEqual([]);
    stub(() => json({ web: {} }));
    expect(await searchWeb('a', { provider: 'brave', apiKey: 'key' })).toEqual([]);
  });

  it('asks Tavily with a POST and SearXNG at its address', async () => {
    const tavily = stub(() => json({ results: [{ title: 'T', url: 'https://t', content: 'c' }] }));
    expect(await searchWeb('q', { provider: 'tavily', apiKey: 'k' }, 2, new AbortController().signal)).toEqual([{ title: 'T', url: 'https://t', snippet: 'c' }]);
    expect(tavily[0]!.init).toMatchObject({ method: 'POST', body: JSON.stringify({ query: 'q', max_results: 2 }) });
    const searx = stub(() => json({ results: 'not a list' }));
    expect(await searchWeb('q', { provider: 'searxng', url: 'https://searx.example//' })).toEqual([]);
    expect(searx[0]!.url).toBe('https://searx.example/search?q=q&format=json');
    stub(() => json({ results: [{ url: 'https://s' }, { title: 'no url' }] }));
    expect(await searchWeb('q', { provider: 'searxng', url: 'https://searx.example' })).toEqual([{ title: '', url: 'https://s', snippet: '' }]);
  });

  it('says what a search service needs, and when it refuses', async () => {
    await expect(searchWeb('q', { provider: 'brave' })).rejects.toThrow('The Brave search needs an API key');
    await expect(searchWeb('q', { provider: 'tavily' })).rejects.toThrow('The Tavily search needs an API key');
    await expect(searchWeb('q', { provider: 'searxng' })).rejects.toThrow('The SearXNG search needs the address');
    stub(() => json({}, 401));
    await expect(searchWeb('q', { provider: 'tavily', apiKey: 'bad' })).rejects.toThrow(new WebError('The search service answered with status 401.'));
  });

  it('reads the DuckDuckGo page without a key, and says when it refuses', async () => {
    const page = '<div class="result"><a class="result__a" href="https://a.org">A</a></div><div class="result"><a class="result__a" href="https://b.org">B</a></div>';
    const requests = stub(() => new Response(page));
    expect(await searchWeb('two words', {}, 1)).toEqual([{ title: 'A', url: 'https://a.org', snippet: '' }]);
    expect(requests[0]!.url).toBe('https://html.duckduckgo.com/html/?q=two%20words');
    stub(() => new Response('<p>no results</p>'));
    expect(await searchWeb('q', { provider: 'duckduckgo' }, 8, new AbortController().signal)).toEqual([]);
    stub(() => new Response('please solve this captcha'));
    await expect(searchWeb('q')).rejects.toThrow('The search page refused the request');
    stub(() => new Response('', { status: 202 }));
    await expect(searchWeb('q')).rejects.toThrow(WebError);
  });
});
