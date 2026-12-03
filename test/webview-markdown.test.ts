import { describe, expect, it } from 'vitest';
import { escapeHtml, inline, renderMarkdown } from '../vscode-extension/src/webview/markdown.js';

/** The Markdown of the chat window: what models write, as safe HTML. */

describe('inline marks', () => {
  it('escapes everything before it adds its own tags', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    expect(inline('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('leaves addresses as they are: marks inside one are part of it', () => {
    expect(inline('see https://example.com/pkg/__init__.py and https://x.dev/a*b*c')).toBe(
      'see <a href="#" data-link="https://example.com/pkg/__init__.py">https://example.com/pkg/__init__.py</a> and <a href="#" data-link="https://x.dev/a*b*c">https://x.dev/a*b*c</a>',
    );
    // The label of a link takes marks, its address does not.
    expect(inline('[**the** docs](https://example.com/__x__)')).toBe('<a href="#" data-link="https://example.com/__x__"><strong>the</strong> docs</a>');
    // Text that looks like a kept piece of markup is not one: NUL is left out.
    expect(inline('a\u00000\u0000b')).toBe('a0b');
    // A bare address ends where a link right after it starts: both stay links, each to its own address.
    expect(inline('see (https://x.com[y](https://z.com)')).toBe('see (<a href="#" data-link="https://x.com">https://x.com</a><a href="#" data-link="https://z.com">y</a>');
  });

  it('knows bold, italics, strikethrough, code and links', () => {
    expect(inline('**bold** __also__ *it* _too_ ~~gone~~')).toBe('<strong>bold</strong> <strong>also</strong> <em>it</em> <em>too</em> <del>gone</del>');
    expect(inline('a snake_case_name and 2*3*4')).toBe('a snake_case_name and 2*3*4');
    expect(inline('see [the docs](https://example.com/a?b=1&c=2) or https://example.org/x.')).toBe(
      'see <a href="#" data-link="https://example.com/a?b=1&amp;c=2">the docs</a> or <a href="#" data-link="https://example.org/x">https://example.org/x</a>.',
    );
    expect(inline('[local](file:///etc/passwd) javascript:alert(1)')).toBe('[local](file:///etc/passwd) javascript:alert(1)');
  });

  it('makes code that names a file a link to it, and leaves other code as it is', () => {
    expect(inline('open `src/app.ts:12` or `README.md`')).toBe(
      'open <a href="#" class="file" data-file="src/app.ts:12"><code>src/app.ts:12</code></a> or <a href="#" class="file" data-file="README.md"><code>README.md</code></a>',
    );
    expect(inline('run `npm test` with `**stars**` and `a<b`')).toBe('run <code>npm test</code> with <code>**stars**</code> and <code>a&lt;b</code>');
  });
});

describe('blocks', () => {
  it('makes paragraphs, with a break for each line, and headings a little smaller', () => {
    expect(renderMarkdown('one\ntwo\r\n\r\nthree')).toBe('<p>one<br>two</p><p>three</p>');
    expect(renderMarkdown('# Title\n###### Small')).toBe('<h3>Title</h3><h6>Small</h6>');
    expect(renderMarkdown('##   Spaced  \n####### seven\n#none')).toBe('<h4>Spaced</h4><p>####### seven<br>#none</p>');
  });

  it('keeps code blocks as they are, with a copy button and their language', () => {
    expect(renderMarkdown('before\n```ts\nconst a = 1 < 2;\n```\nafter')).toBe(
      '<p>before</p><div class="code"><button class="copy" title="Copy" data-copy="const a = 1 &lt; 2;">Copy</button><pre data-language="ts"><code>const a = 1 &lt; 2;</code></pre></div><p>after</p>',
    );
    expect(renderMarkdown('~~~\nno end')).toBe('<div class="code"><button class="copy" title="Copy" data-copy="no end">Copy</button><pre><code>no end</code></pre></div>');
  });

  it('takes the word after the fence as the language, and only a fence as long closes the block', () => {
    expect(renderMarkdown('  ```` c++ title="x"\n"a"\n```\n````\nafter')).toBe(
      '<div class="code"><button class="copy" title="Copy" data-copy="&quot;a&quot;\n```">Copy</button><pre data-language="c++"><code>&quot;a&quot;\n```</code></pre></div><p>after</p>',
    );
    expect(renderMarkdown('```{evil}\nx\n```')).toBe('<div class="code"><button class="copy" title="Copy" data-copy="x">Copy</button><pre><code>x</code></pre></div>');
  });

  it('makes lists, numbered ones from where they start, with lines that go on', () => {
    expect(renderMarkdown('- one\n  more\n* two\n+ three')).toBe('<ul><li>one<br>more</li><li>two</li><li>three</li></ul>');
    expect(renderMarkdown('1. a\n2) b\n\n3. c')).toBe('<ol><li>a</li><li>b</li></ol><ol start="3"><li>c</li></ol>');
    expect(renderMarkdown('text\n- item\nafter')).toBe('<p>text</p><ul><li>item</li></ul><p>after</p>');
    expect(renderMarkdown('0. zero\n\n01) one')).toBe('<ol start="0"><li>zero</li></ol><ol><li>one</li></ol>');
  });

  it('makes quotes, rules and tables', () => {
    expect(renderMarkdown('> quoted\n> **more**\nplain')).toBe('<blockquote><p>quoted<br><strong>more</strong></p></blockquote><p>plain</p>');
    expect(renderMarkdown('a\n\n---\n***')).toBe('<p>a</p><hr><hr>');
    expect(renderMarkdown('| a | b |\n|---|:--:|\n| 1 | `x` |\n| 2 |\n\nend')).toBe(
      '<div class="table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td><code>x</code></td></tr><tr><td>2</td></tr></tbody></table></div><p>end</p>',
    );
    expect(renderMarkdown('a | b\nno rule')).toBe('<p>a | b<br>no rule</p>');
    expect(renderMarkdown('last | line')).toBe('<p>last | line</p>');
  });

  it('nests quotes twenty deep, and leaves the marks of deeper ones as text, however many there are', () => {
    const nested = renderMarkdown(`${'>'.repeat(22)} deep`);
    expect(nested.match(/<blockquote>/g)).toHaveLength(20);
    expect(nested).toContain('<p>&gt;&gt; deep</p>');
    // A line a bot may write: it neither takes long nor runs out of stack.
    const started = Date.now();
    expect(renderMarkdown('>'.repeat(100_000))).toContain('<blockquote>');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('keeps addresses that hold quotes or angle brackets from leaving their attribute', () => {
    const html = inline('see https://x.dev/"onclick=alert(1)><b>');
    // No quote or angle bracket of the text stands as itself: the tag has only the attributes made here.
    expect(html).toMatch(/^see <a href="#" data-link="[^"<>]*">[^"<>]*<\/a>[^"<>]*$/);
  });
});
