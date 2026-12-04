import { isTombstone } from "../codec/codec";
import type { IndexEntry } from "../indexStore/indexStore";
import { availablePath } from "../engine/merge";
import type { Payload } from "../remote/remote";
import { sha256Hex } from "../util/hash";
import type { LegacyListing } from "./legacyReader";
import {
  bindNoteIds,
  type Context,
  conflictCopy,
  context,
  legacyPath,
  type MigrationOptions,
  type MigrationPorts,
  migratedText,
  PRIVATE,
  PUBLIC,
  row as newRow,
  writeText,
  writtenHash,
} from "./migrate";
import { type MappedNote, type MigrationState, reached } from "./store";

export const QUIET_DAYS = 14;
const DAY = 86_400_000;
const LEGACY_DEVICE = "1.1.x";

export interface BridgeResult {
  imported: number;
  quiet: boolean;
}

export interface FinishResult {
  deleted: number;
  changed: number;
  unverified: number;
  unreadable: number;
}

export type FinishPorts = MigrationPorts & { sync(): Promise<void> };

export function bridging(state: MigrationState | null): boolean {
  return reached(state, "pushed") && !reached(state, "deleted");
}

export async function bridge(
  ports: MigrationPorts,
  options: MigrationOptions,
): Promise<BridgeResult> {
  const state = await ports.store.state();
  if (!state?.scope || !bridging(state)) return { imported: 0, quiet: false };
  const ctx = context(ports, options, state.scope);
  const imported = (await catchUp(ctx, await ctx.legacy.notes())) + (await catchUpPosts(ctx));
  const now = ctx.now();
  const quietSince = imported > 0 || !state.quietSince ? now.toISOString() : state.quietSince;
  if (quietSince !== state.quietSince)
    await ctx.store.setState({ ...(await ctx.store.state())!, quietSince });
  return { imported, quiet: now.getTime() - Date.parse(quietSince) >= QUIET_DAYS * DAY };
}

export async function finishMigration(
  ports: FinishPorts,
  options: MigrationOptions,
): Promise<FinishResult> {
  const state = await ports.store.state();
  if (!state?.scope || !reached(state, "pushed")) throw new Error("Finish the upgrade first.");
  const done: FinishResult = { deleted: 0, changed: 0, unverified: 0, unreadable: 0 };
  if (reached(state, "deleted")) return done;
  const ctx = context(ports, options, state.scope);
  await ports.sync();
  const listing = await ctx.legacy.notes();
  await catchUp(ctx, listing);
  await ports.sync();
  await bindNoteIds(ctx);
  const rows = privateRows(await ctx.store.mapped());
  const check = await verifier(ctx);
  const verified: MappedNote[] = [];
  for (const note of listing.notes) {
    const row = rows.get(note.rkey);
    if (row?.cid === note.cid && (await check(row))) verified.push(row);
  }
  await ctx.store.setState({ ...(await ctx.store.state())!, phase: "verified" });
  for (const row of verified) {
    if (await ctx.legacy.delete(row.rkey, row.cid)) done.deleted++;
    else done.changed++;
  }
  done.unverified = listing.notes.length - verified.length;
  done.unreadable = listing.rkeys.size - listing.notes.length;
  await ctx.store.setState({
    ...(await ctx.store.state())!,
    phase: done.changed ? "verified" : "deleted",
    quietSince: ctx.now().toISOString(),
    finishRequested: false,
  });
  return done;
}

async function catchUp(ctx: Context, listing: LegacyListing): Promise<number> {
  await bindNoteIds(ctx);
  const rows = privateRows(await ctx.store.mapped());
  const entries = new Map((await ctx.space.index.entries()).map((e) => [e.rkey, e]));
  let taken: Set<string> | null = null;
  const takenPaths = async () => (taken ??= new Set((await ctx.files.list()).map((f) => f.path)));
  let imported = 0;
  for (const note of listing.notes) {
    const row = rows.get(note.rkey);
    if (row?.cid === note.cid) continue;
    const hash = await writtenHash(note);
    const at = row ? await currentPath(ctx, row, entries) : null;
    let path = at ?? legacyPath(note.path);
    let text = migratedText(ctx, note, path);
    let local: string | null = await sha256Hex(text);
    let copy: string | null = null;
    const existing = await readText(ctx, path);
    if (existing !== text) {
      if (at !== null && row?.local && (await sha256Hex(existing ?? "")) === row.local) {
        await writeText(ctx.files, path, text);
      } else if (at === null) {
        path = availablePath(path, await takenPaths());
        text = migratedText(ctx, note, path);
        local = await sha256Hex(text);
        (await takenPaths()).add(path);
        await writeText(ctx.files, path, text);
      } else {
        copy = await conflictCopy(
          ctx.files,
          path,
          text,
          await takenPaths(),
          LEGACY_DEVICE,
          legacyDate(ctx, note.updatedAt),
        );
        local = null;
      }
    }
    await ctx.store.map({
      ...newRow(note.rkey, path, note.cid, hash),
      noteId: path === at ? (row?.noteId ?? null) : null,
      local,
      copy,
    });
    imported++;
  }
  return imported;
}

async function catchUpPosts(ctx: Context): Promise<number> {
  const rows = (await ctx.store.mapped()).filter((row) => row.target === PUBLIC);
  if (!ctx.publication || rows.length === 0) return 0;
  const docs = new Map((await ctx.legacy.documents(ctx.publication.uri)).map((d) => [d.rkey, d]));
  const entries = new Map((await ctx.published.entries()).map((e) => [e.rkey, e]));
  let taken: Set<string> | null = null;
  let imported = 0;
  for (const row of rows) {
    const doc = docs.get(row.rkey);
    if (!doc) continue;
    const path = entries.get(row.rkey)?.path ?? row.path;
    const text = await readText(ctx, path);
    const seen = {
      published: entries.get(row.rkey)?.hash ?? null,
      note: text === null ? null : await sha256Hex(text),
    };
    const unchanged = row.seen?.published === seen.published && row.seen.note === seen.note;
    if (doc.cid === row.cid && unchanged) continue;
    if (doc.cid !== row.cid && unchanged && doc.markdown !== null && text !== null) {
      const note = {
        rkey: doc.rkey,
        cid: doc.cid,
        uri: "",
        path,
        title: doc.title,
        markdown: doc.markdown,
        frontmatter: {},
      };
      taken ??= new Set((await ctx.files.list()).map((f) => f.path));
      await conflictCopy(
        ctx.files,
        path,
        migratedText(ctx, note, path),
        taken,
        LEGACY_DEVICE,
        legacyDate(ctx, doc.updatedAt),
      );
      imported++;
    }
    await ctx.store.map({ ...row, cid: doc.cid, seen });
  }
  return imported;
}

function legacyDate(ctx: Context, updatedAt: string | null | undefined): Date {
  const date = updatedAt ? new Date(updatedAt) : ctx.now();
  return Number.isNaN(date.getTime()) ? ctx.now() : date;
}

async function currentPath(
  ctx: Context,
  row: MappedNote,
  entries: Map<string, IndexEntry>,
): Promise<string | null> {
  const path = row.noteId ? (entries.get(row.noteId)?.path ?? null) : row.path;
  return path !== null && (await ctx.files.exists(path)) ? path : null;
}

async function verifier(ctx: Context): Promise<(row: MappedNote) => Promise<boolean>> {
  const { codec, remote, index } = ctx.space;
  const records = new Map<string, Payload>(
    (await remote.listAll()).records.map((r) => [r.rkey, r.payload]),
  );
  const entries = new Map((await index.entries()).map((e) => [e.rkey, e]));
  return async (row) => {
    const noteId = row.copy === null ? row.noteId : row.copyId;
    const payload = noteId ? records.get(noteId) : undefined;
    const path = noteId ? entries.get(noteId)?.path : null;
    if (!noteId || !payload || !path || !(await ctx.files.exists(path))) return false;
    try {
      const state = await codec.decode(noteId, payload);
      if (isTombstone(state)) return false;
      const data =
        "inline" in state.content
          ? state.content.inline
          : await codec.openBlob(noteId, await remote.getBlob(state.content.blob));
      return state.path === path && equal(data, await ctx.files.read(path));
    } catch {
      return false;
    }
  };
}

function privateRows(rows: MappedNote[]): Map<string, MappedNote> {
  return new Map(rows.filter((row) => row.target === PRIVATE).map((row) => [row.rkey, row]));
}

async function readText(ctx: Context, path: string): Promise<string | null> {
  return (await ctx.files.exists(path))
    ? new TextDecoder().decode(await ctx.files.read(path))
    : null;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
