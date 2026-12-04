import type { BlobRef } from "../atproto/client";
import {
  imageAlt,
  imageType,
  internalLinkpath,
  isAttachment,
  isInternalUrl,
  linkText,
  parseWikilink,
  plainText,
  type RenderContext,
  type Rendered,
  type Renderer,
  type RenderInput,
  replaceAsync,
  stripPrivate,
} from "./renderer";

const CALLOUT = /^([ \t]*(?:>[ \t]?)+)\[!([^\]\n]+)\][+-]?[ \t]*(.*)$/gm;
const REFERENCE = /^([ \t]{0,3}\[(?!\^)[^\]\n]+\]:[ \t]*)(<[^>\n]*>|\S+)(.*)$/gm;
const INLINE_CODE = /(^|[^`])(`+)(?!`)[\s\S]*?[^`]\2(?!`)/g;
const WIKILINK = /(!?)\[\[([^[\]\n]+?)\]\]/g;
const IMAGE = /!\[([^\]\n]*)\]\((<[^>\n]*>|[^)\s]*)(?:[ \t]+"[^"\n]*")?\)/g;
const LINK = /\[([^\]\n]*)\]\((<[^>\n]*>|[^)\s]*)(?:[ \t]+"[^"\n]*")?\)/g;
const HIGHLIGHT = /==(?=\S)([^\n]*?\S)==/g;
const TEXT_BLOB_LIMIT = 1_000_000;
const PREVIEW_LENGTH = 10_000;
const IMAGE_FACET = "xyz.2877686.obsidian-pds-sync.imageFacet";

interface Scope {
  ctx: RenderContext;
  images: Map<string, BlobRef>;
}

export class MarkpubRenderer implements Renderer {
  async render(note: RenderInput, ctx: RenderContext): Promise<Rendered> {
    const scope: Scope = { ctx, images: new Map() };
    const parts = await Promise.all(
      stripPrivate(note.body).map(async (block) =>
        block.kind === "code" ? block.text : prose(block.text, scope),
      ),
    );
    const markdown = parts.join("").trim();
    const facets = imageFacets(markdown, scope.images);
    const content = (text: Record<string, unknown>) => ({
      $type: "at.markpub.markdown",
      flavor: "gfm",
      text: { $type: "at.markpub.text", ...text, ...(facets.length > 0 ? { facets } : {}) },
    });
    const rendered = { content: content({ markdown }), textContent: plainText(markdown) };
    if (ctx.fits(rendered)) return rendered;

    const textBlob = await ctx.blob(
      new TextEncoder().encode(markdown),
      "text/markdown",
      TEXT_BLOB_LIMIT,
    );
    if (!textBlob) return rendered;
    const preview = previewOf(markdown);
    const blobbed = {
      content: content({ markdown: preview, textBlob }),
      textContent: rendered.textContent,
    };
    return ctx.fits(blobbed) ? blobbed : { ...blobbed, textContent: plainText(preview) };
  }
}

function imageFacets(markdown: string, images: Map<string, BlobRef>): Record<string, unknown>[] {
  const encoder = new TextEncoder();
  const facets: { byteStart: number; facet: Record<string, unknown> }[] = [];
  for (const [snippet, blob] of images) {
    for (
      let at = markdown.indexOf(snippet);
      at >= 0;
      at = markdown.indexOf(snippet, at + snippet.length)
    ) {
      const byteStart = encoder.encode(markdown.slice(0, at)).length;
      const index = { byteStart, byteEnd: byteStart + encoder.encode(snippet).length };
      facets.push({ byteStart, facet: { $type: IMAGE_FACET, index, image: blob } });
    }
  }
  return facets.sort((a, b) => a.byteStart - b.byteStart).map(({ facet }) => facet);
}

function previewOf(markdown: string): string {
  if (markdown.length <= PREVIEW_LENGTH) return markdown;
  const head = markdown.slice(0, PREVIEW_LENGTH);
  const cut = head.lastIndexOf("\n\n");
  return `${cut > 0 ? head.slice(0, cut) : head.replace(/[\uD800-\uDBFF]$/, "")}\n\n…`;
}

async function prose(text: string, scope: Scope): Promise<string> {
  const { ctx } = scope;
  const lines = text
    .replaceAll(
      CALLOUT,
      (_m, quote: string, type: string, title: string) =>
        `${quote}**${title.trim() || capitalize(type)}**`,
    )
    .replaceAll(REFERENCE, (line, label: string, url: string, rest: string) => {
      if (!isInternalUrl(url)) return line;
      const target = ctx.linkTo(internalLinkpath(url));
      return target ? `${label}<${target}>${rest}` : "";
    });
  let out = "";
  let last = 0;
  for (const code of lines.matchAll(INLINE_CODE)) {
    const start = code.index + code[1].length;
    out += (await inline(lines.slice(last, start), scope)) + code[0].slice(code[1].length);
    last = code.index + code[0].length;
  }
  return (out + (await inline(lines.slice(last), scope))).replaceAll(/\n{3,}/g, "\n\n");
}

async function inline(text: string, scope: Scope): Promise<string> {
  const { ctx } = scope;
  const withWikilinks = await replaceAsync(text, WIKILINK, async (_m, bang, inner) => {
    const link = parseWikilink(bang === "!", inner);
    if (link.embed && imageType(link.linkpath))
      return image(link.linkpath, imageAlt(link.alias), scope);
    const url = link.linkpath ? ctx.linkTo(link.linkpath) : null;
    if (url) return `[${escape(linkText(link))}](<${url}>)`;
    return link.embed && !isAttachment(link.linkpath) ? "" : linkText(link);
  });
  const withImages = await replaceAsync(withWikilinks, IMAGE, async (match, alt, url) => {
    if (!isInternalUrl(url)) return match;
    const linkpath = internalLinkpath(url);
    if (imageType(linkpath)) return image(linkpath, imageAlt(alt), scope);
    return alt || linkpath.split("/").pop() || "";
  });
  return withImages
    .replaceAll(LINK, (link, label: string, url: string) => {
      if (!isInternalUrl(url)) return link;
      const target = ctx.linkTo(internalLinkpath(url));
      return target ? `[${label}](<${target}>)` : label;
    })
    .replaceAll(HIGHLIGHT, "$1");
}

async function image(linkpath: string, alt: string, scope: Scope): Promise<string> {
  const found = await scope.ctx.image(linkpath);
  if (!found) return "";
  const snippet = `![${escape(alt)}](<${found.url}>)`;
  scope.images.set(snippet, found.ref);
  return snippet;
}

function escape(text: string): string {
  return text.replaceAll(/[[\]]/g, String.raw`\$&`);
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}
