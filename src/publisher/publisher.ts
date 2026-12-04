import type { BlobRef } from "../atproto/client";
import { DOCUMENT_COLLECTION } from "../settings";
import { blobCid } from "../util/cid";
import { imageSize } from "../util/imageSize";
import { sha256Hex } from "../util/hash";
import { tid } from "../util/tid";
import type { Vault } from "../vault/vault";
import {
  imageType,
  internalLinkpath,
  isInternalUrl,
  parseWikilink,
  type Rendered,
  type Renderer,
} from "./renderer";

export const PUBLISH_PROPERTY = "atproto_publish";
const RECORD_LIMIT = 1_000_000;
const COVER_LIMIT = 1_000_000;

export interface Publication {
  uri: string;
  url: string;
}

export interface PublishedEntry {
  rkey: string;
  path: string;
  publishedAt: string;
  url: string | null;
  hash: string | null;
}

export interface PublishIndex {
  entries(): Promise<PublishedEntry[]>;
  put(entry: PublishedEntry): Promise<void>;
  delete(rkey: string): Promise<void>;
}

export interface ListedDocument {
  rkey: string;
  site: string;
  path: string | null;
  publishedAt: string | null;
}

export interface Documents {
  put(rkey: string, record: Record<string, unknown>): Promise<void>;
  delete(rkey: string): Promise<void>;
  list(): Promise<ListedDocument[]>;
}

export interface Blobs {
  limit(): Promise<number>;
  upload(bytes: Uint8Array, mimeType: string): Promise<BlobRef>;
  url(ref: BlobRef): string;
}

export interface PublisherPorts {
  vault: Vault;
  files: Vault;
  documents: Documents;
  index: PublishIndex;
  renderer: Renderer;
  blobs: Blobs;
}

export interface PublisherOptions {
  publication: Publication;
  parseYaml: (yaml: string) => unknown;
  now?: () => Date;
}

export type Skipped =
  | { path: string; reason: "image too large" | "image not found"; image: string }
  | { path: string; reason: "too long" };

export type PublishStatus =
  | { state: "idle"; published: number; skipped: Skipped[] }
  | { state: "publishing" }
  | { state: "error"; error: unknown };

export interface Publisher {
  reconcile(): Promise<void>;
  publicUrl(path: string): Promise<string | null>;
  onStatus(listener: (status: PublishStatus) => void): () => void;
  dispose(): void;
}

interface Note {
  path: string;
  body: string;
  frontmatter: Record<string, unknown>;
}

interface Unflagged {
  size: number;
  mtime: number;
  unreadable: boolean;
}

export function createPublisher(ports: PublisherPorts, options: PublisherOptions): Publisher {
  const listeners = new Set<(status: PublishStatus) => void>();
  const emit = (status: PublishStatus) => {
    for (const listener of listeners) listener(status);
  };
  const moves: { from: string; to: string }[] = [];
  const unflagged = new Map<string, Unflagged>();
  const unwatch = ports.vault.watch((change) => {
    if (change.type === "rename") moves.push({ from: change.oldPath, to: change.path });
  });
  const applyMoves = async () => {
    const pending = moves.splice(0);
    if (pending.length === 0) return;
    const entries = await ports.index.entries();
    const moved = new Set<PublishedEntry>();
    for (const { from, to } of pending) {
      for (const entry of entries.filter((e) => e.path === from)) {
        entry.path = to;
        moved.add(entry);
      }
    }
    for (const entry of moved) await ports.index.put(entry);
  };
  let queue: Promise<unknown> = Promise.resolve();
  let disposed = false;
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  return {
    reconcile() {
      return serial(async () => {
        if (disposed) return;
        emit({ state: "publishing" });
        try {
          await applyMoves();
          const { published, skipped } = await reconcileOnce(ports, options, unflagged);
          emit({ state: "idle", published, skipped });
        } catch (error) {
          emit({ state: "error", error });
          throw error;
        }
      });
    },
    publicUrl(path) {
      return serial(async () => {
        await applyMoves();
        const entries = await ports.index.entries();
        return entries.find((e) => e.path === path)?.url ?? null;
      });
    },
    onStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      listeners.clear();
      unwatch();
    },
  };
}

async function reconcileOnce(
  ports: PublisherPorts,
  options: PublisherOptions,
  unflagged: Map<string, Unflagged>,
): Promise<{ published: number; skipped: Skipped[] }> {
  const { vault, files: allFiles, documents, index, renderer, blobs } = ports;
  const { publication } = options;
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const files = await vault.list();
  const paths = files.map((f) => f.path);
  const attachments = await allFiles.list();
  const sizes = new Map(attachments.map((f) => [f.path, f.size]));
  const notes: Note[] = [];
  const unreadable = new Set<string>();
  const listed = new Set(paths);
  for (const path of unflagged.keys()) if (!listed.has(path)) unflagged.delete(path);
  for (const { path, size, mtime } of files.filter((f) => /\.md$/i.test(f.path))) {
    const known = unflagged.get(path);
    if (known?.size === size && known.mtime === mtime) {
      if (known.unreadable) unreadable.add(path);
      continue;
    }
    const note = readNote(path, await vault.read(path), options.parseYaml);
    if (note !== "unreadable" && note && flagged(note.frontmatter[PUBLISH_PROPERTY])) {
      notes.push(note);
      unflagged.delete(path);
      continue;
    }
    if (note === "unreadable") unreadable.add(path);
    unflagged.set(path, { size, mtime, unreadable: note === "unreadable" });
  }

  const entries = await index.entries();
  const byPath = new Map<string, PublishedEntry>();
  for (const entry of entries) if (!byPath.has(entry.path)) byPath.set(entry.path, entry);
  const metas = new Map(notes.map((note) => [note.path, metadata(note, publication)]));

  const adoptable = new Map<string, ListedDocument>();
  if (notes.some((note) => !byPath.has(note.path))) {
    const known = new Set(entries.map((e) => e.rkey));
    for (const doc of await documents.list()) {
      if (
        doc.site === publication.uri &&
        doc.path &&
        !known.has(doc.rkey) &&
        !adoptable.has(doc.path)
      )
        adoptable.set(doc.path, doc);
    }
  }

  const resolve = linkResolver(paths);
  const resolveAttachment = linkResolver(attachments.map((f) => f.path));
  const blobLimit = once(() => blobs.limit());
  const fileReads = new Map<string, Promise<{ bytes: Uint8Array; cid: string }>>();
  const readFile = (path: string) => {
    let read = fileReads.get(path);
    if (!read) {
      read = allFiles.read(path).then(async (bytes) => ({ bytes, cid: await blobCid(bytes) }));
      fileReads.set(path, read);
    }
    return read;
  };
  const skipped: Skipped[] = [];
  const kept = new Set<string>();
  for (const note of notes) {
    const meta = metas.get(note.path)!;
    const pending = new Map<string, { bytes: Uint8Array; mimeType: string }>();
    const blobRef = (cid: string, bytes: Uint8Array, mimeType: string): BlobRef => {
      pending.set(cid, { bytes, mimeType });
      return { $type: "blob", ref: { $link: cid }, mimeType, size: bytes.length };
    };
    const skip = (reason: "image too large" | "image not found", image: string) => {
      if (!skipped.some((s) => s.path === note.path && "image" in s && s.image === image))
        skipped.push({ path: note.path, reason, image });
      return null;
    };
    const image = async (linkpath: string, maxSize: number) => {
      const target = resolveAttachment(linkpath, note.path);
      const mimeType = target && imageType(target);
      if (!target || !mimeType) return skip("image not found", target ?? linkpath);
      const cap = Math.min(maxSize, await blobLimit());
      const file = (sizes.get(target) ?? 0) <= cap ? await readFile(target) : null;
      if (!file || file.bytes.length > cap) return skip("image too large", target);
      const ref = blobRef(file.cid, file.bytes, mimeType);
      return { ref, url: blobs.url(ref), size: imageSize(file.bytes) };
    };

    const coverLink = coverLinkpath(note.frontmatter);
    const cover = coverLink ? await image(coverLink, COVER_LIMIT) : null;
    let entry = byPath.get(note.path);
    const doc = entry ? undefined : adoptable.get(meta.path);
    const record = (rendered: Rendered): Record<string, unknown> => ({
      $type: DOCUMENT_COLLECTION,
      site: publication.uri,
      title: meta.title,
      path: meta.path,
      publishedAt: meta.publishedAt ?? entry?.publishedAt ?? doc?.publishedAt ?? now(),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.tags.length > 0 ? { tags: meta.tags } : {}),
      ...(cover ? { coverImage: cover.ref } : {}),
      content: rendered.content,
      textContent: rendered.textContent,
    });
    const fits = (rendered: Rendered) =>
      new TextEncoder().encode(JSON.stringify({ ...record(rendered), updatedAt: now() })).length <=
      RECORD_LIMIT;
    const rendered = await renderer.render(
      { path: note.path, body: note.body },
      {
        linkTo: (linkpath) => {
          const target = resolve(linkpath, note.path);
          return (target && metas.get(target)?.url) || null;
        },
        image: (linkpath, maxSize = Infinity) => image(linkpath, maxSize),
        blob: async (bytes, mimeType, maxSize) =>
          bytes.length <= Math.min(maxSize, await blobLimit())
            ? blobRef(await blobCid(bytes), bytes, mimeType)
            : null,
        fits,
      },
    );
    if (!fits(rendered)) {
      skipped.push({ path: note.path, reason: "too long" });
      if (entry) kept.add(entry.rkey);
      continue;
    }
    if (!entry) {
      if (doc) adoptable.delete(meta.path);
      entry = {
        rkey: doc?.rkey ?? tid(),
        path: note.path,
        publishedAt: doc?.publishedAt ?? now(),
        url: null,
        hash: null,
      };
      await index.put(entry);
    }
    kept.add(entry.rkey);
    const final = record(rendered);
    const hash = await sha256Hex(JSON.stringify(final));
    if (entry.hash === hash && entry.url === meta.url) continue;
    for (const [cid, { bytes, mimeType }] of pending) {
      const uploaded = await blobs.upload(bytes, mimeType);
      if (uploaded.ref.$link !== cid)
        throw new Error("An image didn't upload correctly.", {
          cause: `stored blob ${uploaded.ref.$link}, expected ${cid}`,
        });
    }
    await documents.put(entry.rkey, { ...final, updatedAt: now() });
    await index.put({ ...entry, url: meta.url, hash });
  }

  for (const entry of entries) {
    if (kept.has(entry.rkey) || unreadable.has(entry.path)) continue;
    await documents.delete(entry.rkey);
    await index.delete(entry.rkey);
  }
  return {
    published: notes.length - skipped.filter((s) => s.reason === "too long").length,
    skipped,
  };
}

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | null = null;
  return () => (value ??= load());
}

function coverLinkpath(fm: Record<string, unknown>): string | null {
  const raw = [fm.cover, fm.image, fm.coverImage]
    .map((v): unknown => (Array.isArray(v) ? v[0] : v))
    .find((v) => text(v));
  const value = text(raw);
  if (!value) return null;
  const wikilink = /^!?\[\[([^[\]\n]+)\]\]$/.exec(value);
  if (wikilink) return parseWikilink(true, wikilink[1]).linkpath || null;
  const markdown = /^!?\[[^\]\n]*\]\((<[^>\n]*>|[^)\s]*)\)$/.exec(value);
  const url = markdown ? markdown[1] : value;
  return isInternalUrl(url) ? internalLinkpath(url) : null;
}

function readNote(
  path: string,
  data: Uint8Array,
  parseYaml: (yaml: string) => unknown,
): Note | null | "unreadable" {
  const source = new TextDecoder().decode(data);
  const match = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return null;
  let frontmatter: unknown;
  try {
    frontmatter = parseYaml(match[1] ?? "");
  } catch {
    return "unreadable";
  }
  if (frontmatter === null || frontmatter === undefined) return null;
  if (typeof frontmatter !== "object" || Array.isArray(frontmatter)) return "unreadable";
  return {
    path,
    body: source.slice(match[0].length),
    frontmatter: frontmatter as Record<string, unknown>,
  };
}

export function flagged(value: unknown): boolean {
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

interface Metadata {
  title: string;
  description: string;
  tags: string[];
  path: string;
  publishedAt: string | null;
  url: string;
}

function metadata(note: Note, publication: Publication): Metadata {
  const fm = note.frontmatter;
  const name = note.path.split("/").pop()!.replace(/\.md$/i, "");
  const path = `/${(text(fm.slug) || text(fm.path) || slugify(name)).replace(/^\/+/, "")}`;
  return {
    title: graphemes(text(fm.title) || name, 500),
    description: graphemes(text(fm.description), 3000),
    tags: tags(fm.tags),
    path,
    publishedAt: date(fm.published) ?? date(fm.publishedAt),
    url: publication.url.replace(/\/+$/, "") + encodeURI(path),
  };
}

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function tags(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.map(text) : text(value).split(/[,\s]+/);
  const cleaned = raw.map((t) => graphemes(t.replace(/^#+/, "").trim(), 128)).filter(Boolean);
  return [...new Set(cleaned)];
}

function date(value: unknown): string | null {
  const parsed =
    value instanceof Date
      ? value
      : typeof value === "string" && value.trim()
        ? new Date(value)
        : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null;
}

function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
    .replaceAll(/^-+|-+$/g, "");
  return slug || "untitled";
}

function graphemes(value: string, max: number): string {
  const segments = [...new Intl.Segmenter().segment(value)];
  return segments.length <= max
    ? value
    : segments
        .slice(0, max)
        .map((s) => s.segment)
        .join("");
}

function linkResolver(paths: string[]): (linkpath: string, from: string) => string | null {
  const exact = new Map(paths.map((p) => [p.toLowerCase(), p]));
  return (linkpath, from) => {
    const folder = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
    let path = linkpath.replaceAll("\\", "/");
    if (path.startsWith("./") || path.startsWith("../")) path = join(folder, path);
    path = path.replace(/^\/+/, "");
    for (const name of [`${path}.md`, path]) {
      const hit = exact.get(name.toLowerCase());
      if (hit) return hit;
    }
    for (const name of [`${path}.md`, path]) {
      const tail = `/${name.toLowerCase()}`;
      const matches = paths.filter((p) => p.toLowerCase().endsWith(tail));
      if (matches.length === 0) continue;
      const sibling = matches.find((p) => p.slice(0, p.lastIndexOf("/")) === folder);
      return sibling ?? matches.sort((a, b) => a.length - b.length)[0];
    }
    return null;
  };
}

function join(folder: string, relative: string): string {
  const parts = folder ? folder.split("/") : [];
  for (const part of relative.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.join("/");
}
