import { createSyncEngine, type SyncPorts } from "../engine/engine";
import { availablePath, conflictCopyPath } from "../engine/merge";
import type { PublishIndex } from "../publisher/publisher";
import { sha256Hex } from "../util/hash";
import type { Vault } from "../vault/vault";
import type { SyncRules } from "../vault/rules";
import { FLAG_PRIVATE, FLAG_PUBLIC, FLAG_PUBLIC_1_1_0, flagged } from "./flags";
import {
  composeNote,
  editFrontmatter,
  type FrontmatterEdit,
  legacyHash,
  legacyTitle,
  noteParts,
  type Yaml,
} from "./frontmatter";
import { INDEX_KEYS, type LegacyIndex, readIndex } from "./legacyIndex";
import type { LegacyDocument, LegacyNote, LegacySource } from "./legacyReader";
import {
  type LegacyTarget,
  type MappedNote,
  type MigrationStore,
  PHASES,
  type Phase,
  type Scope,
} from "./store";

export const PRIVATE: LegacyTarget = "e2ee-pds";
export const PUBLIC: LegacyTarget = "standard-site";
const SYNC_PROPERTY = "atproto_sync";
const PUBLISH_PROPERTY = "atproto_publish";

export interface MigrationPorts {
  files: Vault;
  space: SyncPorts;
  legacy: LegacySource;
  store: MigrationStore;
  published: PublishIndex;
  yaml: Yaml;
}

export interface MigrationOptions {
  syncFolder: string;
  legacyPublishFlag: boolean;
  publication: { uri: string; url: string } | null;
  deviceName: string;
  now?: () => Date;
  onProgress?: (progress: MigrationProgress) => void;
}

export interface MigrationProgress {
  phase: Phase;
  done: number;
  total: number;
}

export interface MigrationPlan {
  copied: number;
  restored: number;
  conflicts: number;
  relinked: number;
  unreadable: number;
}

interface LocalNote {
  path: string;
  text: string;
  frontmatter: Record<string, unknown> | null;
  body: string;
  index: LegacyIndex | null;
}

export type Context = MigrationPorts & MigrationOptions & { scope: Scope; now: () => Date };

const RUNS: Partial<Record<Phase, (ctx: Context) => Promise<void>>> = {
  reconciled: reconcile,
  mapped: map,
  stripped: strip,
  pushed: push,
};

export async function migrate(ports: MigrationPorts, options: MigrationOptions): Promise<void> {
  const state = await ports.store.state();
  if (!state?.scope || PHASES.indexOf(state.phase) < PHASES.indexOf("spaceCreated")) {
    throw new Error("Create the remote vault and choose what to sync first.");
  }
  const ctx = context(ports, options, state.scope);
  for (const phase of PHASES.slice(PHASES.indexOf(state.phase) + 1)) {
    const run = RUNS[phase];
    if (!run) break;
    ctx.onProgress?.({ phase, done: 0, total: 0 });
    await run(ctx);
    await ports.store.setState({ ...state, phase });
  }
}

export function context<P extends MigrationPorts>(
  ports: P,
  options: MigrationOptions,
  scope: Scope,
): P & Context {
  return { ...ports, ...options, scope, now: options.now ?? (() => new Date()) };
}

export function rulesFor(scope: Scope, syncFolder: string, excludes: string[]): SyncRules {
  const folder = trimSlashes(syncFolder.trim());
  if (scope === "flagged") return { mode: "property", folders: [], excludes };
  return folder
    ? { mode: "folders", folders: [folder], excludes }
    : { mode: "vault", folders: [], excludes };
}

export async function planMigration(
  ports: Pick<MigrationPorts, "files" | "legacy" | "yaml">,
  options: Pick<MigrationOptions, "syncFolder" | "legacyPublishFlag">,
  scope: Scope,
): Promise<MigrationPlan> {
  const listing = await ports.legacy.notes();
  const notes = await readNotes(ports);
  const mine = indexedBy(notes, PRIVATE);
  let restored = 0;
  let conflicts = 0;
  for (const remote of listing.notes) {
    const local = mine.get(remote.rkey);
    if (!local) restored++;
    else if (local.index?.cid !== remote.cid && (await changedLocally(local))) conflicts++;
  }
  const inScope = notes.filter((n) => inLegacyScope(n.path, options.syncFolder));
  const relinked = inScope.filter(
    (n) => n.index?.target === PUBLIC && publicFlag(n, options),
  ).length;
  const existing =
    scope === "vault"
      ? (await ports.files.list()).filter((f) => inLegacyScope(f.path, options.syncFolder, true))
          .length
      : inScope.filter((n) => publicFlag(n, options) || flagged(n.frontmatter?.[FLAG_PRIVATE]))
          .length;
  return {
    copied: existing + restored + conflicts,
    restored,
    conflicts,
    relinked,
    unreadable: listing.rkeys.size - listing.notes.length,
  };
}

async function reconcile(ctx: Context): Promise<void> {
  const listing = await ctx.legacy.notes();
  const mine = indexedBy(await readNotes(ctx), PRIVATE);
  const taken = new Set((await ctx.files.list()).map((f) => f.path));
  let done = 0;
  for (const remote of listing.notes) {
    ctx.onProgress?.({ phase: "reconciled", done: done++, total: listing.notes.length });
    const hash = await writtenHash(remote);
    const stamp: LegacyIndex = {
      target: PRIVATE,
      rkey: remote.rkey,
      cid: remote.cid,
      uri: remote.uri,
      hash,
      syncedAt: ctx.now().toISOString(),
    };
    const local = mine.get(remote.rkey);
    if (!local) {
      const path = availablePath(legacyPath(remote.path), taken);
      taken.add(path);
      await writeText(ctx.files, path, legacyNoteText(remote, stamp, ctx.yaml));
    } else if (local.index?.cid === remote.cid) {
      continue;
    } else if (await changedLocally(local)) {
      const copy = await conflictCopy(
        ctx.files,
        local.path,
        legacyNoteText(remote, null, ctx.yaml),
        taken,
        ctx.deviceName,
        ctx.now(),
      );
      await ctx.store.map({ ...row(remote.rkey, local.path, remote.cid, hash), copy });
      await writeText(
        ctx.files,
        local.path,
        editFrontmatter(local.text, { remove: [], set: { pds_cid: remote.cid, pds_hash: hash } }),
      );
    } else {
      await writeText(ctx.files, local.path, legacyNoteText(remote, stamp, ctx.yaml));
    }
  }
}

export async function conflictCopy(
  files: Vault,
  path: string,
  content: string,
  taken: Set<string>,
  label: string,
  date: Date,
): Promise<string> {
  const first = conflictCopyPath(path, label, date, new Set());
  const tried = new Set<string>();
  let candidate = first;
  for (; taken.has(candidate); candidate = availablePath(first, tried)) {
    tried.add(candidate);
    if (new TextDecoder().decode(await files.read(candidate)) === content) return candidate;
  }
  taken.add(candidate);
  await writeText(files, candidate, content);
  return candidate;
}

export function row(rkey: string, path: string, cid: string, hash: string): MappedNote {
  return {
    target: PRIVATE,
    rkey,
    path,
    cid,
    hash,
    publishedAt: null,
    url: null,
    noteId: null,
    local: null,
    copy: null,
    copyId: null,
  };
}

async function map(ctx: Context): Promise<void> {
  const indexed = (await readNotes(ctx)).filter(
    (n): n is LocalNote & { index: LegacyIndex } =>
      n.index?.target === PRIVATE || n.index?.target === PUBLIC,
  );
  const { publication } = ctx;
  const documents =
    publication && indexed.some((n) => n.index.target === PUBLIC)
      ? new Map((await ctx.legacy.documents(publication.uri)).map((d) => [d.rkey, d]))
      : new Map<string, LegacyDocument>();
  const known = new Map(
    (await ctx.store.mapped()).map((mapped) => [`${mapped.target}/${mapped.rkey}`, mapped]),
  );
  for (const note of indexed) {
    const { path, index } = note;
    const target = index.target as LegacyTarget;
    const edit = stripping(note, ctx);
    const unchanged = target === PRIVATE && !(await changedLocally(note));
    const doc = target === PUBLIC ? documents.get(index.rkey) : undefined;
    const prior = known.get(`${target}/${index.rkey}`);
    const copied = prior?.cid === index.cid && prior.copy !== null;
    await ctx.store.map({
      target,
      rkey: index.rkey,
      path,
      cid: index.cid,
      hash: index.hash,
      publishedAt: doc ? (doc.publishedAt ?? ctx.now().toISOString()) : null,
      url:
        doc?.path && publication?.url
          ? publication.url.replace(/\/+$/, "") + encodeURI(doc.path)
          : null,
      noteId: prior?.noteId ?? null,
      local: unchanged
        ? await sha256Hex(edit ? editFrontmatter(note.text, edit) : note.text)
        : null,
      copy: copied ? prior.copy : null,
      copyId: copied ? prior.copyId : null,
    });
  }
}

async function strip(ctx: Context): Promise<void> {
  const notes = await readNotes(ctx);
  let done = 0;
  for (const note of notes) {
    ctx.onProgress?.({ phase: "stripped", done: done++, total: notes.length });
    const edit = stripping(note, ctx);
    if (!edit) continue;
    const text = editFrontmatter(note.text, edit);
    if (text !== note.text) await writeText(ctx.files, note.path, text);
  }
  const live = new Set((await ctx.published.entries()).map((e) => e.rkey));
  for (const mapped of await ctx.store.mapped()) {
    if (mapped.target !== PUBLIC || mapped.publishedAt === null || live.has(mapped.rkey)) continue;
    await ctx.published.put({
      rkey: mapped.rkey,
      path: mapped.path,
      publishedAt: mapped.publishedAt,
      url: mapped.url,
      hash: null,
    });
  }
}

function stripping(note: LocalNote, ctx: Context): FrontmatterEdit | null {
  const fm = note.frontmatter;
  if (!fm) return null;
  const edit: FrontmatterEdit = {
    remove: INDEX_KEYS.filter((key) => key in fm),
    set: {},
    renames: {},
  };
  if (inLegacyScope(note.path, ctx.syncFolder)) {
    const legacyPublish = legacyPublishKey(note, ctx);
    const publicKey = FLAG_PUBLIC in fm ? FLAG_PUBLIC : legacyPublish ? FLAG_PUBLIC_1_1_0 : null;
    const isPublic = publicFlag(note, ctx);
    const sync = ctx.scope === "flagged" && (isPublic || flagged(fm[FLAG_PRIVATE]));
    if (publicKey) edit.remove.push(publicKey);
    if (legacyPublish && publicKey !== FLAG_PUBLIC_1_1_0) edit.remove.push(FLAG_PUBLIC_1_1_0);
    if (FLAG_PRIVATE in fm) edit.remove.push(FLAG_PRIVATE);
    if (isPublic) {
      edit.set[PUBLISH_PROPERTY] = true;
      if (publicKey) edit.renames![publicKey] = PUBLISH_PROPERTY;
    }
    if (sync) {
      edit.set[SYNC_PROPERTY] = true;
      if (FLAG_PRIVATE in fm) edit.renames![FLAG_PRIVATE] = SYNC_PROPERTY;
    }
  }
  return edit.remove.length > 0 || Object.keys(edit.set).length > 0 ? edit : null;
}

async function push(ctx: Context): Promise<void> {
  const engine = createSyncEngine(ctx.space, { deviceName: () => ctx.deviceName, now: ctx.now });
  const unsubscribe = engine.onStatus((status) => {
    if (status.state === "syncing")
      ctx.onProgress?.({ phase: "pushed", done: status.done, total: status.total });
  });
  try {
    await engine.run("manual");
  } finally {
    unsubscribe();
    await engine.dispose();
  }
  await bindNoteIds(ctx);
}

export async function bindNoteIds(ctx: Pick<Context, "space" | "store">): Promise<void> {
  const ids = new Map<string, string>();
  for (const entry of await ctx.space.index.entries())
    if (entry.path !== null) ids.set(entry.path, entry.rkey);
  for (const mapped of await ctx.store.mapped()) {
    const noteId = mapped.noteId ?? ids.get(mapped.path) ?? null;
    const copyId = mapped.copyId ?? (mapped.copy === null ? null : (ids.get(mapped.copy) ?? null));
    if (noteId !== mapped.noteId || copyId !== mapped.copyId)
      await ctx.store.map({ ...mapped, noteId, copyId });
  }
}

export function migratedText(ctx: Context, note: LegacyNote, path: string): string {
  const text = legacyNoteText(note, null, ctx.yaml);
  const { frontmatter, body } = noteParts(text, ctx.yaml);
  const edit = stripping({ path, text, frontmatter, body, index: null }, ctx);
  return edit ? editFrontmatter(text, edit) : text;
}

async function readNotes(ports: Pick<MigrationPorts, "files" | "yaml">): Promise<LocalNote[]> {
  const notes: LocalNote[] = [];
  for (const { path } of await ports.files.list()) {
    if (!path.endsWith(".md")) continue;
    const text = new TextDecoder().decode(await ports.files.read(path));
    const { frontmatter, body } = noteParts(text, ports.yaml);
    notes.push({ path, text, frontmatter, body, index: readIndex(frontmatter ?? undefined) });
  }
  return notes;
}

function indexedBy(notes: LocalNote[], target: LegacyTarget): Map<string, LocalNote> {
  const byRkey = new Map<string, LocalNote>();
  for (const note of notes) if (note.index?.target === target) byRkey.set(note.index.rkey, note);
  return byRkey;
}

async function changedLocally(note: LocalNote): Promise<boolean> {
  const fm = note.frontmatter ?? {};
  return (
    (await legacyHash(PRIVATE, fm, legacyTitle(fm, note.path), note.body)) !== note.index?.hash
  );
}

function writtenFrontmatter(note: LegacyNote): Record<string, unknown> {
  const fm: Record<string, unknown> = { ...note.frontmatter };
  for (const key of INDEX_KEYS) delete fm[key];
  if (fm.title === undefined) fm.title = note.title;
  fm[FLAG_PRIVATE] = true;
  return fm;
}

export function writtenHash(note: LegacyNote): Promise<string> {
  const fm = writtenFrontmatter(note);
  return legacyHash(PRIVATE, fm, legacyTitle(fm, legacyPath(note.path)), note.markdown);
}

function legacyNoteText(note: LegacyNote, stamp: LegacyIndex | null, yaml: Yaml): string {
  const fm = writtenFrontmatter(note);
  if (stamp) {
    Object.assign(fm, {
      pds_target: stamp.target,
      pds_rkey: stamp.rkey,
      pds_cid: stamp.cid,
      pds_uri: stamp.uri,
      pds_hash: stamp.hash,
      pds_synced_at: stamp.syncedAt,
    });
  }
  return composeNote(fm, note.markdown, yaml);
}

function publicFlag(
  note: LocalNote,
  options: Pick<MigrationOptions, "legacyPublishFlag">,
): boolean {
  return flagged(note.frontmatter?.[FLAG_PUBLIC]) || legacyPublishKey(note, options);
}

function legacyPublishKey(
  note: LocalNote,
  options: Pick<MigrationOptions, "legacyPublishFlag">,
): boolean {
  return (
    options.legacyPublishFlag &&
    note.index !== null &&
    flagged(note.frontmatter?.[FLAG_PUBLIC_1_1_0])
  );
}

function inLegacyScope(path: string, syncFolder: string, anyFile = false): boolean {
  if (!anyFile && !path.endsWith(".md")) return false;
  const folder = trimSlashes(syncFolder.trim());
  return !folder || path === folder || path.startsWith(`${folder}/`);
}

export function legacyPath(path: string): string {
  const trimmed = trimSlashes(path);
  return trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
}

export function writeText(vault: Vault, path: string, text: string): Promise<void> {
  return vault.write(path, new TextEncoder().encode(text));
}

function trimSlashes(path: string): string {
  return path.replaceAll(/^\/+|\/+$/g, "");
}
