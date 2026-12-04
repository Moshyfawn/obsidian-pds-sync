import type { BlobRef } from "../atproto/client";
import type { ImageSize } from "../util/imageSize";
import { splitLines } from "../util/lines";

export interface RenderInput {
  path: string;
  body: string;
}

export interface PublicImage {
  ref: BlobRef;
  url: string;
  size: ImageSize | null;
}

export interface RenderContext {
  linkTo(linkpath: string): string | null;
  image(linkpath: string, maxSize?: number): Promise<PublicImage | null>;
  blob(bytes: Uint8Array, mimeType: string, maxSize: number): Promise<BlobRef | null>;
  fits(rendered: Rendered): boolean;
}

export interface Rendered {
  content: Record<string, unknown>;
  textContent: string;
}

export interface Renderer {
  render(note: RenderInput, ctx: RenderContext): Promise<Rendered>;
}

const IMAGE_TYPES: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
};

export function imageType(path: string): string | null {
  return IMAGE_TYPES[extension(path)] ?? null;
}

export function isAttachment(path: string): boolean {
  const ext = extension(path);
  return ext !== "" && ext !== "md";
}

function extension(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export async function replaceAsync(
  text: string,
  pattern: RegExp,
  replace: (match: string, ...groups: string[]) => Promise<string> | string,
): Promise<string> {
  const matches = [...text.matchAll(pattern)];
  const replacements = await Promise.all(matches.map(async (m) => replace(m[0], ...m.slice(1))));
  let out = "";
  let last = 0;
  matches.forEach((m, i) => {
    out += text.slice(last, m.index) + replacements[i];
    last = m.index + m[0].length;
  });
  return out + text.slice(last);
}

export type Block = { kind: "code" | "prose"; text: string };

const FENCE = /^[ \t]*(?:>[ \t]?)*[ \t]*(`{3,}|~{3,})/;
const BLOCK_ID = /(^|[ \t])\^[A-Za-z0-9-]+[ \t]*$/;

export function stripPrivate(body: string): Block[] {
  const blocks: Block[] = [];
  const push = (kind: Block["kind"], line: string) => {
    const last = blocks.at(-1);
    if (last?.kind === kind) last.text += line;
    else blocks.push({ kind, text: line });
  };
  let fence: string | null = null;
  let comment = false;
  for (const line of splitLines(body)) {
    if (fence !== null) {
      push("code", line);
      const close = FENCE.exec(line);
      if (
        close &&
        close[1].startsWith(fence[0]) &&
        close[1].length >= fence.length &&
        line.trim().endsWith(close[1])
      )
        fence = null;
      continue;
    }
    const open = comment ? null : FENCE.exec(line);
    if (
      open &&
      !(open[1].startsWith("`") && line.slice(open.index + open[0].length).includes("`"))
    ) {
      fence = open[1];
      push("code", line);
      continue;
    }
    const parts = line.split("%%");
    let kept = "";
    for (const [i, part] of parts.entries()) {
      if (i > 0) comment = !comment;
      if (!comment) kept += part;
    }
    if (comment && !kept.trim()) continue;
    const eol = /\r?\n$/.exec(line)?.[0] ?? "";
    const text = kept.replace(/\r?\n$/, "").replace(BLOCK_ID, "");
    if (parts.length > 1 && !text.trim()) continue;
    push("prose", text + (comment ? "\n" : eol));
  }
  return blocks;
}

export interface Wikilink {
  embed: boolean;
  linkpath: string;
  subpath: string;
  alias: string | null;
}

export function parseWikilink(embed: boolean, inner: string): Wikilink {
  const bar = inner.search(/\\?\|/);
  const target = bar < 0 ? inner : inner.slice(0, bar);
  const alias = bar < 0 ? null : inner.slice(bar).replace(/^\\?\|/, "");
  const hash = target.indexOf("#");
  return {
    embed,
    linkpath: (hash < 0 ? target : target.slice(0, hash)).trim(),
    subpath: hash < 0 ? "" : target.slice(hash + 1).trim(),
    alias: alias?.trim() || null,
  };
}

export function linkText(link: Wikilink): string {
  if (link.alias) return link.alias;
  const name = link.linkpath.split("/").pop()?.replace(/\.md$/i, "") ?? "";
  const heading = link.subpath.startsWith("^") ? "" : link.subpath.replaceAll("#", " > ");
  if (!name) return heading;
  return heading ? `${name} > ${heading}` : name;
}

export function imageAlt(alias: string | null): string {
  return (alias ?? "").replace(/(^|\|)\s*\d+(?:x\d+)?\s*$/, "").trim();
}

export function isInternalUrl(url: string): boolean {
  const bare = url.replaceAll(/^<|>$/g, "");
  return (
    bare !== "" &&
    !bare.startsWith("#") &&
    !bare.startsWith("//") &&
    !/^[a-z][a-z0-9+.-]*:/i.test(bare)
  );
}

export function internalLinkpath(url: string): string {
  const bare = url.replaceAll(/^<|>$/g, "").split("#")[0];
  try {
    return decodeURI(bare);
  } catch {
    return bare;
  }
}

export function plainText(markdown: string): string {
  return markdown
    .replaceAll(/^[ \t]*(?:>[ \t]?)*[ \t]*(`{3,}|~{3,}).*$/gm, "")
    .replaceAll(/`([^`\n]+)`/g, "$1")
    .replaceAll(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll(/<[^>\n]+>/g, "")
    .replaceAll(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replaceAll(/^[ \t]*(?:>[ \t]?)+/gm, "")
    .replaceAll(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "")
    .replaceAll(/(\*\*|__|~~|\*|_)(?=\S)([^\n]*?\S)\1/g, "$2")
    .replaceAll(/\\([\\`*_{}[\]()#+\-.!|~>])/g, "$1")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}
