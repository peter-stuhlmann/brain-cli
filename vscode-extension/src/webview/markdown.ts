/**
 * Markdown as models write it, turned into HTML for the chat window: headings, lists, quotes,
 * code blocks, tables, rules, and inline code, bold, italics, strikethrough and links.
 *
 * Everything is escaped first; only the tags made here reach the page. Links carry their
 * target in a data attribute: the page hands them to the extension, which opens web pages in
 * the browser and files in the editor. Inline code that looks like a path opens that file.
 */

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A path with a file name, maybe with a line: "src/app.ts", "README.md:12". */
const PATH = /^(?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]+(?::\d+)?$/;

/** Bold, italics, strikethrough and links in a piece of text that holds no code. */
function emphasis(escaped: string): string {
  // Addresses are kept out of the marks: "__init__" or "*" in one stays as it is. Each stands
  // in the text as its index between NULs, which never stay in the text.
  const kept: string[] = [];
  const keep = (markup: string) => `\0${kept.push(markup) - 1}\0`;
  const marked = escaped
    .replace(/\0/g, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, url: string) => `${keep(`<a href="#" data-link="${url}">`)}${label}${keep('</a>')}`)
    // A bare address ends where a link kept before it starts.
    .replace(/(^|[\s(])(https?:\/\/[^\s<\0]+[^\s<\0.,;:!?)])/g, (_, before: string, url: string) => `${before}${keep(`<a href="#" data-link="${url}">${url}</a>`)}`)
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/__(?=\S)([\s\S]*?\S)__/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  return kept.reduce((html, markup, index) => html.replace(`\0${index}\0`, () => markup), marked);
}

/** One line of text with its inline marks. */
export function inline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part, i) => {
      if (i % 2 === 0) return emphasis(escapeHtml(part));
      const code = part.slice(1, -1);
      const escaped = escapeHtml(code);
      return PATH.test(code) ? `<a href="#" class="file" data-file="${escaped}"><code>${escaped}</code></a>` : `<code>${escaped}</code>`;
    })
    .join('');
}

const FENCE = /^\s*(?:`{3,}|~{3,})/;
const HEADING = /^#{1,6}(?=\s)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const QUOTE = /^\s*>\s?/;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;
/** A line indented under a list item goes on with it. */
const LIST_MORE = /^\s{2,}\S/;

/** The lines of a text, taken one after the other. */
class Lines {
  private next = 0;

  constructor(private readonly lines: string[]) {}

  /** The next line, left for later; "" after the last. */
  peek(): string {
    return this.lines[this.next] ?? '';
  }

  take(): string | undefined {
    return this.lines[this.next++];
  }

  /** The lines from here on that pass `test`, up to the first that does not. */
  takeWhile(test: (line: string) => boolean): string[] {
    const start = this.next;
    for (let line = this.lines[this.next]; line !== undefined && test(line); line = this.lines[this.next]) this.next++;
    return this.lines.slice(start, this.next);
  }
}

/** A block of code, from the line that opens it with `opening` to the one that closes it, or the end. */
function codeBlock(opening: string, line: string, lines: Lines): string {
  const closing = opening.trim();
  // The language is the word right after the fence: "```ts title" gives "ts".
  const language = line.slice(opening.length).trim().replace(/[^\w+#.-][\s\S]*$/, '');
  const code = escapeHtml(lines.takeWhile((next) => !next.trim().startsWith(closing)).join('\n'));
  lines.take();
  const attribute = language ? ` data-language="${escapeHtml(language)}"` : '';
  return `<div class="code"><button class="copy" title="Copy" data-copy="${code}">Copy</button><pre${attribute}><code>${code}</code></pre></div>`;
}

/** The cells of a table row: "| a | b |" gives ["a", "b"]. */
function cells(row: string): string[] {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

/** A table from its head line; the rule under it comes next, then the rows. */
function table(head: string, lines: Lines): string {
  lines.take();
  const row = (line: string, cell: 'th' | 'td') => `<tr>${cells(line).map((text) => `<${cell}>${inline(text)}</${cell}>`).join('')}</tr>`;
  const rows = lines.takeWhile((line) => line.includes('|')).map((line) => row(line, 'td'));
  return `<div class="table"><table><thead>${row(head, 'th')}</thead><tbody>${rows.join('')}</tbody></table></div>`;
}

/** A list from its first line, which starts with `marker`: numbered when that is a number, from that number on. */
function list(first: string, marker: string, lines: Lines): string {
  const items = [inline(first.slice(marker.length))];
  for (const line of lines.takeWhile((next) => LIST_MARKER.test(next) || LIST_MORE.test(next))) {
    const next = LIST_MARKER.exec(line);
    if (next) items.push(inline(line.slice(next[0].length)));
    else items[items.length - 1] += `<br>${inline(line.trim())}`;
  }
  const number = parseInt(marker.trim(), 10);
  const tag = Number.isNaN(number) ? 'ul' : 'ol';
  const start = tag === 'ol' && number !== 1 ? ` start="${number}"` : '';
  return `<${tag}${start}>${items.map((item) => `<li>${item}</li>`).join('')}</${tag}>`;
}

/** Quotes in quotes go this deep; the marks of deeper ones stay as text. Each level is a call of `renderBlocks`. */
const QUOTES_NESTED = 20;

/** Markdown to HTML. */
export function renderMarkdown(text: string): string {
  return renderBlocks(text, 0);
}

/** The blocks of a text that stands in quotes `depth` deep. */
function renderBlocks(text: string, depth: number): string {
  const lines = new Lines(text.replace(/\r\n?/g, '\n').split('\n'));
  const blocks: string[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    if (paragraph.length) blocks.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    paragraph = [];
  };
  const add = (block: string) => {
    endParagraph();
    blocks.push(block);
  };

  for (let line = lines.take(); line !== undefined; line = lines.take()) {
    const fence = FENCE.exec(line);
    const heading = HEADING.exec(line);
    const marker = LIST_MARKER.exec(line);
    if (fence) add(codeBlock(fence[0], line, lines));
    else if (!line.trim()) endParagraph();
    else if (heading) {
      const level = Math.min(heading[0].length + 2, 6);
      add(`<h${level}>${inline(line.slice(heading[0].length).trim())}</h${level}>`);
    } else if (RULE.test(line)) add('<hr>');
    else if (line.includes('|') && TABLE_RULE.test(lines.peek())) add(table(line, lines));
    else if (depth < QUOTES_NESTED && QUOTE.test(line)) {
      const quoted = [line, ...lines.takeWhile((next) => QUOTE.test(next))];
      add(`<blockquote>${renderBlocks(quoted.map((next) => next.replace(QUOTE, '')).join('\n'), depth + 1)}</blockquote>`);
    } else if (marker) add(list(line, marker[0], lines));
    else paragraph.push(line);
  }
  endParagraph();
  return blocks.join('');
}
