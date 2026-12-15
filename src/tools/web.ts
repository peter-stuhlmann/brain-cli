/**
 * Reading the web: fetching a page as text and searching.
 *
 * Search works without setup through DuckDuckGo's HTML page, which is not an
 * official API and can refuse automated requests. For dependable results a
 * search service with an API key can be configured (see SearchConfig).
 */

const USER_AGENT = 'Mozilla/5.0 (compatible; brain-cli)';
const MAX_BYTES = 5_000_000;

/** A page that cannot be fetched or a search that cannot be made. The message says why, for the model. */
export class WebError extends Error {}

export interface SearchConfig {
  provider?: 'duckduckgo' | 'brave' | 'tavily' | 'searxng';
  /** API key (brave, tavily). */
  apiKey?: string;
  /** Base URL of the instance (searxng). */
  url?: string;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  euro: '€',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  szlig: 'ß',
  laquo: '«',
  raquo: '»',
  deg: '°',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1]!.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name] ?? whole;
  });
}

/** Turns an HTML page into readable text that keeps headings, lists, links and code. */
export function htmlToText(html: string): string {
  let s = html.replace(/\r/g, '');
  // Prefer the main content when the page marks it.
  const main = /<(main|article)\b[^>]*>([\s\S]*)<\/\1>/i.exec(s);
  if (main && main[2]!.length > 500) s = main[2]!;
  else s = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(s)?.[1] ?? s;

  const kept: string[] = [];
  const keep = (text: string) => `\u0000${kept.push(text) - 1}\u0000`;

  s = s
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template|iframe|nav|footer|form)\b[\s\S]*?<\/\1>/gi, '')
    // Code keeps its line breaks; everything else is reflowed below.
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, code: string) => keep(`\n\n\`\`\`\n${decodeEntities(code.replace(/<[^>]+>/g, '')).trim()}\n\`\`\`\n\n`))
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, code: string) => `\`${code.replace(/<[^>]+>/g, '')}\``)
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, text: string) => `\n\n${'#'.repeat(Number(level))} ${text}\n\n`)
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, text: string) => {
      const label = text.replace(/<[^>]+>/g, '').trim();
      if (!label) return '';
      return /^https?:/i.test(href) ? `[${label}](${href})` : label;
    })
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<br\s*\/?>|<\/(tr|dd|dt)>/gi, '\n')
    .replace(/<\/(p|div|section|ul|ol|table|blockquote|header)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  s = decodeEntities(s)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\u0000(\d+)\u0000/g, (_, index: string) => kept[Number(index)]!)
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

export interface Page {
  url: string;
  status: number;
  contentType: string;
  text: string;
  /** Where the page sends the reader on another host; it is not fetched then. */
  redirect?: string;
}

/** Reads a response body as text, up to `MAX_BYTES`. */
async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size >= MAX_BYTES) {
      await reader.cancel();
      break;
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Whether a URL starts with its scheme ("https:", "mailto:"). In "localhost:8080/x" what comes before the port is a host. */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i;

/** The URL as it is fetched: one without a scheme is taken to be https. Throws for one that is no URL at all. */
export function parseUrl(url: string): URL {
  try {
    return new URL(HAS_SCHEME.test(url) ? url : `https://${url}`);
  } catch {
    throw new WebError(`"${url}" is not a valid URL.`);
  }
}

/** The host a URL points to, which approvals are tied to; the text itself when it is no URL (fetching it reports that). */
export function hostOf(url: string): string {
  try {
    return parseUrl(url).host;
  } catch {
    return url;
  }
}

/** The signal of a request: it ends after `ms`, or earlier when the turn is stopped. */
const withTimeout = (ms: number, signal: AbortSignal | undefined) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

/** The codes of Node.js for a certificate it cannot check. */
const CERTIFICATE_PROBLEM = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/;
const NAME_NOT_FOUND = new Set(['ENOTFOUND', 'EAI_AGAIN']);

/**
 * In words, why a request got no answer: Node.js says only "fetch failed", and keeps the reason in
 * `cause`. Where a browser on the same computer gets through, it is mostly a program that looks into
 * HTTPS connections (an antivirus, the firewall of a company) with a certificate of its own, or a
 * proxy: Node.js takes neither the certificates nor the proxy of the system settings.
 */
export function connectionProblem(err: unknown, url: URL | string, ms: number): WebError {
  const host = new URL(url).host;
  const failure = err instanceof Error ? err : new Error(String(err));
  if (failure.name === 'TimeoutError') return new WebError(`${host} did not answer within ${ms / 1000} s.`);
  const cause: unknown = failure.cause;
  const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : '';
  if (CERTIFICATE_PROBLEM.test(code)) {
    return new WebError(
      `The connection to ${host} was refused: its certificate could not be checked (${code}). If a browser on this computer gets through, a program there looks into HTTPS connections (an antivirus, the firewall of a company) with a certificate Node.js does not know, as it does not use the certificates of the system. Give it that certificate with the environment variable NODE_EXTRA_CA_CERTS=/path/to/certificate.pem, or let a recent Node.js use those of the system with NODE_OPTIONS=--use-system-ca.`,
    );
  }
  if (NAME_NOT_FOUND.has(code)) return new WebError(`The name ${host} could not be found (${code}): there is no network, or no name server can be reached.`);
  if (code) {
    return new WebError(
      `No connection to ${host} (${code}). If this computer reaches the web through a proxy: Node.js does not take it from the system settings. Set HTTPS_PROXY to its address and, with a recent Node.js, NODE_USE_ENV_PROXY=1.`,
    );
  }
  return new WebError(`The request to ${host} failed: ${failure.message}.`);
}

/** Sends a request with a time limit. A failure is explained in words; a stop of the turn stays what it is. */
async function request(url: URL | string, init: RequestInit, ms: number, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: withTimeout(ms, signal) });
  } catch (err) {
    throw signal?.aborted ? err : connectionProblem(err, url, ms);
  }
}

/** How many redirects on the same host are followed. */
const MAX_REDIRECTS = 10;

/** A host as approvals see it for redirects: "www.example.org" is the same place as "example.org". */
const sameHost = (one: URL, other: URL) => one.host.toLowerCase().replace(/^www\./, '') === other.host.toLowerCase().replace(/^www\./, '');

/** Where a redirect leads, relative to the page that sent it; undefined for what is no http(s) URL. */
function redirectTarget(location: string, from: URL): URL | undefined {
  try {
    const next = new URL(location, from);
    return /^https?:$/.test(next.protocol) ? next : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetches a URL and returns its content as text; HTML is converted. Redirects are followed on the
 * host that was asked for only: the approval was for that host. A redirect to another one ends with
 * `redirect`, and the page there is fetched only when asked for again, so that it is approved too.
 */
export async function fetchPage(url: string, signal?: AbortSignal): Promise<Page> {
  const target = parseUrl(url);
  if (!/^https?:$/.test(target.protocol)) throw new WebError('Only http and https URLs can be fetched.');

  let current = target;
  let response: Response;
  for (let hops = 0; ; hops++) {
    response = await request(
      current,
      { headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/json,text/plain,*/*;q=0.8', 'accept-language': 'en,de;q=0.8' }, redirect: 'manual' },
      30_000,
      signal,
    );
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (location === null) break;
    await response.body?.cancel();
    const next = redirectTarget(location, current);
    if (!next) throw new WebError(`${current.href} redirects to "${location}", which cannot be fetched.`);
    if (!sameHost(next, target)) return { url: current.href, status: response.status, contentType: '', text: '', redirect: next.href };
    if (hops === MAX_REDIRECTS) throw new WebError(`${target.href} redirects more than ${MAX_REDIRECTS} times.`);
    current = next;
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (/^(image|audio|video|font)\/|application\/(pdf|zip|octet-stream)/.test(contentType)) {
    await response.body?.cancel();
    throw new WebError(`The URL returned ${contentType}, which cannot be read as text.`);
  }
  const body = await readLimited(response);
  const isHtml = contentType.includes('html') || (!contentType && /^\s*<(!doctype|html)/i.test(body));
  return { url: current.href, status: response.status, contentType, text: isHtml ? htmlToText(body) : body.trim() };
}

/** Parses the result page of html.duckduckgo.com. */
export function parseDuckDuckGo(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/i).slice(1);
  for (const block of blocks) {
    const link = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!link) continue;
    let url = decodeEntities(link[1]!);
    const redirect = /[?&]uddg=([^&]+)/.exec(url);
    if (redirect) url = decodeURIComponent(redirect[1]!);
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:/i.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue; // skip ads
    const snippet = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(a|div|span)>/i.exec(block)?.[1] ?? '';
    const clean = (text: string) => decodeEntities(text.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    results.push({ title: clean(link[2]!), url, snippet: clean(snippet) });
  }
  return results;
}

/** The value at `key` of an object, if `value` is one. */
const field = (value: unknown, key: string): unknown => (value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined);

/**
 * What a search service says in words when it refuses, such as how long to wait: the text of its
 * answer, or of the message in its JSON (`{"detail": {"error": …}}`, `{"error": …}`, `{"message": …}`).
 */
async function refusalOf(response: Response): Promise<string> {
  const text = (await response.text()).trim();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return text.startsWith('<') ? '' : text.slice(0, 300);
  }
  const said = [field(field(data, 'detail'), 'error'), field(data, 'detail'), field(data, 'error'), field(data, 'message')].find((value) => typeof value === 'string');
  return typeof said === 'string' ? said.slice(0, 300) : '';
}

/** Asks a search service and returns its answer as JSON. */
async function getJson(url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
  const response = await request(url, init, 20_000, signal);
  if (!response.ok) {
    const said = await refusalOf(response);
    throw new WebError(`The search service answered with status ${response.status}${said ? `: ${said}` : '.'}`);
  }
  return response.json();
}
const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The results of a search service in the common form: a list of objects with title, url and a field for the excerpt. */
function resultsOf(list: unknown, snippetField: string, cleanSnippet: (text: string) => string = (text) => text): SearchResult[] {
  return (Array.isArray(list) ? list : []).map((item: unknown) => ({ title: textOf(field(item, 'title')), url: textOf(field(item, 'url')), snippet: cleanSnippet(textOf(field(item, snippetField))) }));
}

const BROWSER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

/** Searches the web with the configured service. */
export async function searchWeb(query: string, config: SearchConfig = {}, limit = 8, signal?: AbortSignal): Promise<SearchResult[]> {
  const provider = config.provider ?? 'duckduckgo';
  const q = encodeURIComponent(query);
  let results: SearchResult[];

  if (provider === 'brave') {
    if (!config.apiKey) throw new WebError('The Brave search needs an API key ("search.apiKey" in the config).');
    const data = await getJson(`https://api.search.brave.com/res/v1/web/search?q=${q}&count=${limit}`, { headers: { 'x-subscription-token': config.apiKey, accept: 'application/json' } }, signal);
    results = resultsOf(field(field(data, 'web'), 'results'), 'description', (text) => decodeEntities(text.replace(/<[^>]+>/g, '')));
  } else if (provider === 'tavily') {
    // Without a key Tavily's keyless access answers, free and with a lower limit (docs.tavily.com/documentation/keyless).
    const access: Record<string, string> = config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : { 'x-tavily-access-mode': 'keyless' };
    const data = await getJson('https://api.tavily.com/search', { method: 'POST', headers: { 'content-type': 'application/json', ...access }, body: JSON.stringify({ query, max_results: limit }) }, signal);
    results = resultsOf(field(data, 'results'), 'content');
  } else if (provider === 'searxng') {
    if (!config.url) throw new WebError('The SearXNG search needs the address of an instance ("search.url" in the config).');
    const data = await getJson(`${config.url.replace(/\/+$/, '')}/search?q=${q}&format=json`, { headers: { accept: 'application/json' } }, signal);
    results = resultsOf(field(data, 'results'), 'content');
  } else {
    const response = await request(`https://html.duckduckgo.com/html/?q=${q}`, { headers: { 'user-agent': BROWSER_AGENT, 'accept-language': 'en,de;q=0.8' } }, 20_000, signal);
    const html = await response.text();
    results = parseDuckDuckGo(html);
    if (!results.length && (response.status !== 200 || /anomaly|captcha|challenge/i.test(html))) {
      throw new WebError(
        'DuckDuckGo refused the search: it turns away automated searches, from some networks every time. The user can set up another search service with "brain config search"; Tavily works even without a key. Until then web_fetch still fetches a known URL.',
      );
    }
  }
  return results.filter((r) => r.url).slice(0, limit);
}
