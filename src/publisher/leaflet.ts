import { splitLines } from "../util/lines";
import {
  imageAlt,
  imageType,
  internalLinkpath,
  isAttachment,
  isInternalUrl,
  linkText,
  parseWikilink,
  type PublicImage,
  type RenderContext,
  type Rendered,
  type Renderer,
  type RenderInput,
  stripPrivate,
} from "./renderer";

type Feature = { $type: string; [key: string]: unknown };
type Block = { $type: string; [key: string]: unknown };

interface Facet {
  index: { byteStart: number; byteEnd: number };
  features: Feature[];
}

interface RichText {
  plaintext: string;
  facets: Facet[];
}

interface Span {
  start: number;
  end: number;
  feature: Feature;
}

interface ListItem {
  indent: number;
  ordered: boolean;
  start: number;
  checked: boolean | null;
  lines: string[];
  children: ListItem[];
}

const FACET = "pub.leaflet.richtext.facet";
const IMAGE_LIMIT = 1_000_000;
const FENCE = /^([ \t]*(?:>[ \t]?)*[ \t]*)(`{3,}|~{3,})(.*)$/;
const REFERENCE =
  /^[ \t]{0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*(<[^>\n]*>|\S+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^([ \t]*)([-*+]|(\d{1,9})[.)])(?:[ \t]+(?:\[([ xX])\](?:[ \t]+|$))?(.*))?$/;
const CALLOUT = /^\[!([^\]\n]+)\][+-]?[ \t]*(.*)$/;
const TABLE_DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const TAG = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*)?\/?>/;
const AUTOLINK = /^<((?:https?|mailto):[^\s<>]+)>/i;
const BARE_URL = /^https?:\/\/[^\s<>]*[^\s<>.,:;!?"')\]*_~]/;
const EXTERNAL = /^(?:https?|mailto):/i;
const EMPHASIS: [string, string][] = [
  ["**", "bold"],
  ["__", "bold"],
  ["~~", "strikethrough"],
  ["==", "highlight"],
  ["*", "italic"],
  ["_", "italic"],
];

export class LeafletRenderer implements Renderer {
  async render(note: RenderInput, ctx: RenderContext): Promise<Rendered> {
    const parts = stripPrivate(note.body);
    const refs = new Map<string, string>();
    for (const part of parts) {
      if (part.kind !== "prose") continue;
      part.text = splitLines(part.text)
        .filter((line) => {
          const ref = REFERENCE.exec(line.replace(/\r?\n$/, ""));
          if (ref && !refs.has(normalizeLabel(ref[1])))
            refs.set(normalizeLabel(ref[1]), ref[2].replaceAll(/^<|>$/g, ""));
          return !ref;
        })
        .join("");
    }
    const found = new Map<string, PublicImage | null>();
    const convert = () => {
      const images: Block[] = [];
      const image = (linkpath: string, alt: string) => {
        if (!found.has(linkpath)) found.set(linkpath, null);
        const size = found.get(linkpath)?.size;
        if (size) images.push(imageBlock(found.get(linkpath)!, size, alt));
      };
      const inline = (text: string) => richText(text, new Inline(ctx, refs, image));
      const drain = () => images.splice(0);
      return parts.flatMap((part) =>
        part.kind === "code" ? codeBlocks(part.text) : proseBlocks(part.text, inline, drain),
      );
    };
    convert();
    for (const linkpath of found.keys())
      found.set(linkpath, await ctx.image(linkpath, IMAGE_LIMIT));
    const blocks = convert();
    return {
      content: {
        $type: "pub.leaflet.content",
        pages: [
          {
            $type: "pub.leaflet.pages.linearDocument",
            blocks: blocks.map((block) => ({
              $type: "pub.leaflet.pages.linearDocument#block",
              block,
            })),
          },
        ],
      },
      textContent: blocks.map(blockText).filter(Boolean).join("\n\n"),
    };
  }
}

function imageBlock(
  image: PublicImage,
  aspectRatio: { width: number; height: number },
  alt: string,
): Block {
  return {
    $type: "pub.leaflet.blocks.image",
    image: image.ref,
    aspectRatio,
    ...(alt ? { alt } : {}),
  };
}

function codeBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let open: { prefix: string; fence: string; language: string; lines: string[] } | null = null;
  const finish = () => {
    if (!open) return;
    blocks.push({
      $type: "pub.leaflet.blocks.code",
      plaintext: open.lines.join("\n"),
      ...(open.language ? { language: open.language } : {}),
    });
    open = null;
  };
  for (const line of text.replace(/\r?\n$/, "").split(/\r?\n/)) {
    const fence = FENCE.exec(line);
    if (!open) {
      if (fence)
        open = {
          prefix: fence[1],
          fence: fence[2],
          language: fence[3].trim().split(/\s+/)[0] ?? "",
          lines: [],
        };
      continue;
    }
    const body = unprefix(line, open.prefix);
    const close = FENCE.exec(body);
    if (
      close &&
      close[2].startsWith(open.fence[0]) &&
      close[2].length >= open.fence.length &&
      !close[3].trim()
    )
      finish();
    else open.lines.push(body);
  }
  finish();
  return blocks;
}

function unprefix(line: string, prefix: string): string {
  const quotes = (prefix.match(/>/g) ?? []).length;
  let rest = line;
  for (let i = 0; i < quotes; i++) rest = rest.replace(/^[ \t]*>[ \t]?/, "");
  const indent = /^[ \t]*/.exec(prefix.replace(/^.*>[ \t]?/, ""))?.[0].length ?? 0;
  return rest.replace(new RegExp(`^[ \\t]{0,${indent}}`), "");
}

function proseBlocks(
  text: string,
  inline: (text: string) => RichText,
  drain: () => Block[],
): Block[] {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    const joined = paragraph.map((line) => line.trim()).join("\n");
    paragraph = [];
    if (joined) pushText(blocks, "pub.leaflet.blocks.text", inline(joined));
    blocks.push(...drain());
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const setext = paragraph.length > 0 ? SETEXT.exec(line) : null;
    if (!line.trim()) {
      flush();
      i++;
    } else if (setext) {
      const title = paragraph.map((l) => l.trim()).join("\n");
      paragraph = [];
      pushText(blocks, "pub.leaflet.blocks.header", inline(title), {
        level: setext[1].startsWith("=") ? 1 : 2,
      });
      i++;
    } else if (HEADING.test(line)) {
      flush();
      const [, hashes, title = ""] = HEADING.exec(line)!;
      pushText(blocks, "pub.leaflet.blocks.header", inline(title), { level: hashes.length });
      i++;
    } else if (RULE.test(line)) {
      flush();
      blocks.push({ $type: "pub.leaflet.blocks.horizontalRule" });
      i++;
    } else if (QUOTE.test(line)) {
      flush();
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]))
        quoted.push(lines[i++].replace(/^ {0,3}>[ \t]?/, ""));
      blocks.push(...quoteBlocks(quoted, inline));
    } else if (ITEM.test(line) && !(paragraph.length > 0 && !startsList(line))) {
      flush();
      const items: string[] = [];
      while (i < lines.length && continuesList(lines, i, items.length > 0)) items.push(lines[i++]);
      blocks.push(...listBlocks(items, inline));
    } else if (/^ {0,3}\$\$/.test(line) && mathEnd(lines, i) >= 0) {
      flush();
      const end = mathEnd(lines, i);
      const tex = lines
        .slice(i, end + 1)
        .join("\n")
        .trim()
        .slice(2, -2)
        .trim();
      if (tex) blocks.push({ $type: "pub.leaflet.blocks.math", tex });
      i = end + 1;
    } else if (isTable(lines, i)) {
      flush();
      const rows = [cells(line)];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim())
        rows.push(cells(lines[i++]));
      const markdown = rows.map((row, r) =>
        row.map((cell) => (r === 0 && cell ? `**${cell}**` : cell)).join(" | "),
      );
      pushText(blocks, "pub.leaflet.blocks.text", inline(markdown.join("\n")));
    } else {
      paragraph.push(line);
      i++;
    }
    blocks.push(...drain());
  }
  flush();
  return blocks;
}

function mathEnd(lines: string[], start: number): number {
  const first = lines[start].trim();
  if (first.length > 4 && first.endsWith("$$")) return start;
  for (let i = start + 1; i < lines.length; i++) if (lines[i].trimEnd().endsWith("$$")) return i;
  return -1;
}

function isTable(lines: string[], i: number): boolean {
  const delimiter = lines[i + 1];
  return (
    lines[i].includes("|") &&
    delimiter !== undefined &&
    delimiter.includes("-") &&
    TABLE_DELIMITER.test(delimiter) &&
    cells(lines[i]).length === cells(delimiter).length
  );
}

function startsList(line: string): boolean {
  const item = ITEM.exec(line);
  return !!item && (!item[3] || item[3] === "1") && !!item[5]?.trim();
}

function continuesList(lines: string[], i: number, started: boolean): boolean {
  const line = lines[i];
  if (!started) return true;
  if (ITEM.test(line)) return true;
  if (!line.trim()) {
    const next = lines.slice(i + 1).find((l) => l.trim());
    return next !== undefined && (ITEM.test(next) || /^[ \t]/.test(next));
  }
  if (/^[ \t]/.test(line)) return true;
  const previous = lines[i - 1];
  return (
    previous.trim() !== "" &&
    !HEADING.test(line) &&
    !RULE.test(line) &&
    !QUOTE.test(line) &&
    !FENCE.test(line)
  );
}

function cells(row: string): string[] {
  const inner = row
    .trim()
    .replace(/^\|/, "")
    .replace(/(^|[^\\])\|$/, "$1");
  return splitUnescapedPipes(inner).map((cell) => cell.trim().replaceAll(String.raw`\|`, "|"));
}

function splitUnescapedPipes(row: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "|" && row[i - 1] !== "\\") {
      parts.push(row.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(row.slice(start));
  return parts;
}

function quoteBlocks(lines: string[], inline: (text: string) => RichText): Block[] {
  const text = lines.map((line) => line.replace(/^(?:[ \t]*>[ \t]?)+/, ""));
  const callout = CALLOUT.exec(text[0] ?? "");
  if (callout)
    text[0] = `**${escapeMarkdown(callout[2].trim() || capitalize(callout[1].trim()))}**`;
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    const joined = paragraph.join("\n").trim();
    paragraph = [];
    if (joined) pushText(blocks, "pub.leaflet.blocks.blockquote", inline(joined));
  };
  for (const line of text) {
    if (line.trim()) paragraph.push(line.trim());
    else flush();
  }
  flush();
  return blocks;
}

function listBlocks(lines: string[], inline: (text: string) => RichText): Block[] {
  const roots: ListItem[] = [];
  const stack: ListItem[] = [];
  for (const line of lines) {
    const item = ITEM.exec(line);
    if (!item) {
      if (line.trim()) stack.at(-1)?.lines.push(line.trim());
      continue;
    }
    const indent = width(item[1]);
    const node: ListItem = {
      indent,
      ordered: item[3] !== undefined,
      start: item[3] === undefined ? 1 : Number(item[3]),
      checked: item[4] === undefined ? null : item[4] !== " ",
      lines: [item[5]?.trim() ?? ""],
      children: [],
    };
    while ((stack.at(-1)?.indent ?? -1) >= indent) stack.pop();
    (stack.at(-1)?.children ?? roots).push(node);
    stack.push(node);
  }
  const blocks: Block[] = [];
  for (const run of runs(roots)) blocks.push(list(run, inline));
  return blocks;
}

function width(indent: string): number {
  return [...indent].reduce((n, ch) => n + (ch === "\t" ? 4 : 1), 0);
}

function runs(items: ListItem[]): ListItem[][] {
  const out: ListItem[][] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (last && last[0].ordered === item.ordered) last.push(item);
    else out.push([item]);
  }
  return out;
}

function list(items: ListItem[], inline: (text: string) => RichText): Block {
  const ordered = items[0].ordered;
  const type = ordered ? "pub.leaflet.blocks.orderedList" : "pub.leaflet.blocks.unorderedList";
  return {
    $type: type,
    ...(ordered && items[0].start !== 1 ? { startIndex: items[0].start } : {}),
    children: items.map((item) => listItem(item, type, inline)),
  };
}

function listItem(item: ListItem, type: string, inline: (text: string) => RichText): Block {
  const ordered = type === "pub.leaflet.blocks.orderedList";
  const children = item.children.map((child) => ({ ...child, ordered: item.children[0].ordered }));
  const nested =
    children.length === 0
      ? {}
      : children[0].ordered === ordered
        ? { children: children.map((child) => listItem(child, type, inline)) }
        : { [ordered ? "unorderedListChildren" : "orderedListChildren"]: list(children, inline) };
  return {
    $type: `${type}#listItem`,
    content: { $type: "pub.leaflet.blocks.text", ...richFields(inline(item.lines.join("\n"))) },
    ...(item.checked === null ? {} : { checked: item.checked }),
    ...nested,
  };
}

function pushText(
  blocks: Block[],
  $type: string,
  rich: RichText,
  extra: Record<string, unknown> = {},
): void {
  if (!rich.plaintext.trim()) return;
  blocks.push({ $type, ...extra, ...richFields(rich) });
}

function richFields(rich: RichText): Record<string, unknown> {
  return { plaintext: rich.plaintext, ...(rich.facets.length > 0 ? { facets: rich.facets } : {}) };
}

function blockText(block: Block): string {
  if (typeof block.plaintext === "string") return block.plaintext;
  if (typeof block.alt === "string") return block.alt;
  if (typeof block.tex === "string") return block.tex;
  if (Array.isArray(block.children)) return block.children.map(itemText).join("\n");
  return "";
}

function itemText(item: Block): string {
  const content = (item.content as Block).plaintext as string;
  const nested = Array.isArray(item.children)
    ? item.children
    : ((item.orderedListChildren ?? item.unorderedListChildren) as Block | undefined)?.children;
  return [content, ...((nested as Block[] | undefined) ?? []).map(itemText)].join("\n");
}

class Inline {
  text = "";
  bytes = 0;
  spans: Span[] = [];

  constructor(
    readonly ctx: RenderContext,
    readonly refs: Map<string, string>,
    readonly image: (linkpath: string, alt: string) => void,
  ) {}

  add(text: string): void {
    this.text += text;
    this.bytes += new TextEncoder().encode(text).length;
  }

  mark(start: number, feature: Feature): void {
    if (this.bytes > start) this.spans.push({ start, end: this.bytes, feature });
  }

  link(label: string, url: string | null, linking: boolean): void {
    const start = this.bytes;
    parse(label, this, false);
    if (url && linking) this.mark(start, { $type: `${FACET}#link`, uri: url });
  }

  target(url: string): string | null {
    const bare = url.replaceAll(/^<|>$/g, "");
    if (!isInternalUrl(bare)) return EXTERNAL.test(bare) ? bare : null;
    return this.ctx.linkTo(internalLinkpath(bare));
  }
}

function richText(markdown: string, out: Inline): RichText {
  parse(markdown, out, true);
  const trimmed = out.text.replace(/\s+$/, "");
  const limit = new TextEncoder().encode(trimmed).length;
  return { plaintext: trimmed, facets: facets(out.spans, limit) };
}

function facets(spans: Span[], limit: number): Facet[] {
  const bounds = [...new Set(spans.flatMap((s) => [s.start, Math.min(s.end, limit)]))].sort(
    (a, b) => a - b,
  );
  const out: Facet[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const [byteStart, byteEnd] = [bounds[i], bounds[i + 1]];
    const features = spans
      .filter((s) => s.start <= byteStart && s.end >= byteEnd)
      .map((s) => s.feature);
    if (byteEnd > byteStart && features.length > 0)
      out.push({ index: { byteStart, byteEnd }, features });
  }
  return out;
}

function parse(src: string, out: Inline, linking: boolean): void {
  let i = 0;
  let literal = "";
  const emit = () => {
    out.add(literal);
    literal = "";
  };
  while (i < src.length) {
    const rest = src.slice(i);
    const ch = src[i];
    if (ch === "\\" && /^[\\`*_{}[\]()#+\-.!|~>=<$%]/.test(src[i + 1] ?? "")) {
      literal += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(rest)![0];
      const close = findRun(src, i + run.length, run);
      if (close < 0) {
        literal += run;
        i += run.length;
        continue;
      }
      emit();
      let code = src.slice(i + run.length, close).replaceAll("\n", " ");
      if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
      const start = out.bytes;
      out.add(code);
      out.mark(start, { $type: `${FACET}#code` });
      i = close + run.length;
      continue;
    }
    const wiki = /^(!?)\[\[([^[\]\n]+?)\]\]/.exec(rest);
    if (wiki) {
      emit();
      const link = parseWikilink(wiki[1] === "!", wiki[2]);
      const url = link.linkpath ? out.ctx.linkTo(link.linkpath) : null;
      if (link.embed && imageType(link.linkpath)) out.image(link.linkpath, imageAlt(link.alias));
      else if (url || !link.embed || isAttachment(link.linkpath))
        out.link(escapeMarkdown(linkText(link)), url, linking);
      i += wiki[0].length;
      continue;
    }
    const inlineLink =
      ch === "[" || (ch === "!" && src[i + 1] === "[")
        ? parseLink(src, ch === "!" ? i + 1 : i, out.refs)
        : null;
    if (inlineLink) {
      emit();
      const url = out.target(inlineLink.url);
      const bare = inlineLink.url.replaceAll(/^<|>$/g, "");
      if (ch === "!" && isInternalUrl(bare)) {
        const linkpath = internalLinkpath(bare);
        if (imageType(linkpath)) out.image(linkpath, imageAlt(inlineLink.label));
        else out.add(inlineLink.label || linkpath.split("/").pop() || "");
      } else out.link(ch === "!" ? inlineLink.label || bare : inlineLink.label, url, linking);
      i = inlineLink.end;
      continue;
    }
    if (ch === "<") {
      const auto = AUTOLINK.exec(rest);
      if (auto) {
        emit();
        out.link(escapeMarkdown(auto[1].replace(/^mailto:/i, "")), auto[1], linking);
        i += auto[0].length;
        continue;
      }
      const tag = TAG.exec(rest);
      if (tag) {
        if (tag[1].toLowerCase() === "br") literal += "\n";
        i += tag[0].length;
        continue;
      }
    }
    if ((ch === "h" || ch === "H") && !/\w/.test(src[i - 1] ?? "")) {
      const url = BARE_URL.exec(rest);
      if (url) {
        emit();
        const start = out.bytes;
        out.add(url[0]);
        if (linking) out.mark(start, { $type: `${FACET}#link`, uri: url[0] });
        i += url[0].length;
        continue;
      }
    }
    const emphasis = EMPHASIS.find(([token]) => rest.startsWith(token));
    if (emphasis) {
      const [token, kind] = emphasis;
      const close = opens(src, i, token) ? findCloser(src, i + token.length, token) : -1;
      if (close > i + token.length) {
        emit();
        const start = out.bytes;
        parse(src.slice(i + token.length, close), out, linking);
        out.mark(start, { $type: `${FACET}#${kind}` });
        i = close + token.length;
        continue;
      }
      literal += token;
      i += token.length;
      continue;
    }
    literal += ch;
    i++;
  }
  emit();
}

function opens(src: string, i: number, token: string): boolean {
  const next = src[i + token.length];
  if (next === undefined || /\s/.test(next)) return false;
  return !token.startsWith("_") || !/[\p{L}\p{N}]/u.test(src[i - 1] ?? "");
}

function findCloser(src: string, from: number, token: string): number {
  let i = from;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === "`") {
      const run = /^`+/.exec(src.slice(i))![0];
      const close = findRun(src, i + run.length, run);
      i = close < 0 ? i + run.length : close + run.length;
      continue;
    }
    if (src.startsWith(token, i) && !/\s/.test(src[i - 1]) && i > from) {
      let end = i;
      while (src[end + token.length] === token[0]) end++;
      if (!token.startsWith("_") || !/[\p{L}\p{N}]/u.test(src[end + token.length] ?? ""))
        return end;
      i = end + token.length;
      continue;
    }
    i++;
  }
  return -1;
}

function findRun(src: string, from: number, run: string): number {
  let i = src.indexOf(run, from);
  while (i >= 0) {
    if (src[i - 1] !== "`" && src[i + run.length] !== "`") return i;
    i = src.indexOf(run, i + run.length);
  }
  return -1;
}

function parseLink(
  src: string,
  open: number,
  refs: Map<string, string>,
): { label: string; url: string; end: number } | null {
  if (src[open + 1] === "^") return null;
  let depth = 0;
  let close = -1;
  for (let j = open; j < src.length; j++) {
    if (src[j] === "\\") j++;
    else if (src[j] === "[") depth++;
    else if (src[j] === "]" && --depth === 0) {
      close = j;
      break;
    }
  }
  if (close < 0) return null;
  const label = src.slice(open + 1, close);
  const after = src.slice(close + 1);
  const inline = /^\((<[^>\n]*>|[^)\s]*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/.exec(after);
  if (inline) return { label, url: inline[1], end: close + 1 + inline[0].length };
  const full = /^\[([^\]\n]*)\]/.exec(after);
  const key = normalizeLabel(full?.[1] || label);
  const url = refs.get(key);
  if (url === undefined) return null;
  return { label, url, end: close + 1 + (full ? full[0].length : 0) };
}

function normalizeLabel(label: string): string {
  return label.trim().replaceAll(/\s+/g, " ").toLowerCase();
}

function escapeMarkdown(text: string): string {
  return text.replaceAll(/[\\`*_[\]<>~=$]/g, String.raw`\$&`);
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}
