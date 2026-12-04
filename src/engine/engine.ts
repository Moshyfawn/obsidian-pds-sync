import {
  type Codec,
  type FileKind,
  type FileState,
  type Tombstone,
  fileKind,
  isTombstone,
} from "../codec/codec";
import type { Base, IndexEntry, IndexStore } from "../indexStore/indexStore";
import type { Payload, Remote, RemoteOp } from "../remote/remote";
import { sha256Hex } from "../util/hash";
import { type Vault, type VaultFile, VanishedFile } from "../vault/vault";
import { availablePath, conflictCopyPath, mergeLines } from "./merge";
import { RenameLog } from "./renames";

export type SyncReason = "open" | "resume" | "interval" | "change" | "manual" | "rescan";

export interface Unreadable {
  rkey: string;
  path: string | null;
}

export type SyncStatus =
  | { state: "idle"; tooLarge: string[]; unreadable: Unreadable[]; otherMode: number | null }
  | { state: "syncing"; reason: SyncReason; done: number; total: number }
  | { state: "error"; reason: SyncReason; error: unknown };

export interface SyncEngine {
  run(reason: SyncReason): Promise<void>;
  onStatus(listener: (status: SyncStatus) => void): () => void;
  dispose(): Promise<void>;
}

export interface SyncPorts {
  vault: Vault;
  remote: Remote;
  index: IndexStore;
  codec: Codec;
}

export interface SyncOptions {
  deviceName: () => string;
  now?: () => Date;
}

export function createSyncEngine(ports: SyncPorts, options: SyncOptions): SyncEngine {
  const listeners = new Set<(status: SyncStatus) => void>();
  const emit = (status: SyncStatus) => {
    for (const listener of listeners) listener(status);
  };
  const renames = new RenameLog(ports.vault);
  const hashes = new Map<string, LocalHash>();
  let queue: Promise<void> = Promise.resolve();
  let pending: Promise<void> | null = null;
  let disposed = false;

  return {
    run(reason) {
      if (pending) return pending;
      const result = queue.then(async () => {
        pending = null;
        if (disposed) return;
        const progress = (done: number, total: number) =>
          emit({ state: "syncing", reason, done, total });
        progress(0, 0);
        try {
          emit({
            state: "idle",
            ...(await syncOnce(ports, options, renames, hashes, reason, progress)),
          });
        } catch (error) {
          emit({ state: "error", reason, error });
          throw error;
        }
      });
      pending = result;
      queue = result.catch(() => {});
      return result;
    },
    onStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      listeners.clear();
      renames.dispose();
      return queue;
    },
  };
}

type Version = Base & { data?: Uint8Array };
type Loaded = Base & { data: Uint8Array };

interface LocalHash {
  size: number;
  mtime: number;
  hash: string;
}

interface Run extends SyncPorts {
  deviceName: string;
  now: () => Date;
  renames: RenameLog;
  files: Map<string, VaultFile>;
  hashes: Map<string, LocalHash>;
  indexedPaths: Map<string, string | null>;
  localPaths: Set<string>;
  restore: Set<string>;
  tooLarge: string[];
  unreadable: Map<string, string | null>;
  advance: () => void;
  rev: string;
  changes: Map<string, RemoteOp[]>;
  blind: boolean;
  unreconciled: Map<string, IndexEntry>;
  vanished: boolean;
}

type PutOp = Extract<RemoteOp, { type: "put" }>;

interface Incoming {
  op: PutOp;
  state: FileState;
}

const FULL_LISTING_INTERVAL = 24 * 60 * 60 * 1000;

async function syncOnce(
  ports: SyncPorts,
  options: SyncOptions,
  renames: RenameLog,
  hashes: Map<string, LocalHash>,
  reason: SyncReason,
  progress: (done: number, total: number) => void,
) {
  await renames.applyTo(ports.index);
  const entries = await ports.index.entries();
  const now = options.now ?? (() => new Date());
  const startedAt = now().getTime();
  const local = await ports.vault.list();
  const localPaths = new Set(local.map((f) => f.path));
  for (const path of hashes.keys()) if (!localPaths.has(path)) hashes.delete(path);
  const full =
    reason === "rescan" ||
    entries.some((e) => e.excluded && e.path !== null && localPaths.has(e.path));
  const cursor = await ports.index.cursor();
  const age = cursor ? startedAt - cursor.listedAt : null;
  const list = full || age === null || age < 0 || age >= FULL_LISTING_INTERVAL;
  const { rev, changes, listed, blind } = await remoteChanges(
    ports.remote,
    cursor?.rev ?? null,
    list,
    entries,
  );
  const listedAt = listed || !cursor ? startedAt : cursor.listedAt;
  const restore = listed ? await restorable(ports, entries, localPaths) : new Set<string>();

  const indexed = new Set(entries.map((e) => e.rkey).filter((rkey) => !restore.has(rkey)));
  const unreadable = new Map<string, string | null>();
  for (const rkey of cursor?.unreadable ?? []) {
    if (!listed && !changes.has(rkey))
      unreadable.set(rkey, entries.find((e) => e.rkey === rkey)?.path ?? null);
  }
  const incoming: Incoming[] = [];
  for (const ops of changes.values()) {
    const op = ops.at(-1);
    if (op?.type !== "put" || indexed.has(op.rkey)) continue;
    try {
      const state = await decode(ports, op);
      if (!isTombstone(state)) incoming.push({ op, state });
    } catch (err) {
      if (!(err instanceof UnreadableRecord)) throw err;
      unreadable.set(op.rkey, null);
    }
  }
  const claimed = new Set([...entries.map((e) => e.path), ...incoming.map((i) => i.state.path)]);
  const outgoing = new Set(local.map((f) => f.path).filter((path) => !claimed.has(path)));
  let done = 0;
  const total = entries.filter((e) => e.base === null).length + incoming.length + outgoing.size;
  progress(done, total);

  const indexedPaths = new Map(entries.map((e) => [e.rkey, e.path]));
  const run: Run = {
    ...ports,
    index: trackPaths(ports.index, indexedPaths),
    deviceName: options.deviceName(),
    now,
    renames,
    files: new Map(local.map((f) => [f.path, f])),
    hashes,
    indexedPaths,
    localPaths,
    restore,
    tooLarge: [],
    unreadable,
    advance: () => progress(++done, total),
    rev,
    changes,
    blind,
    unreconciled: new Map(entries.filter((e) => !unreadable.has(e.rkey)).map((e) => [e.rkey, e])),
    vanished: false,
  };

  for (const entry of entries) {
    await reconcileOnce(run, entry);
    if (entry.base === null) run.advance();
  }

  const unbound = unboundPaths(run);
  for (const tier of TIERS) {
    for (const item of paced(
      incoming,
      tier,
      (i) => i.state.path,
      (i) => contentSize(i.state),
    )) {
      await unlessVanished(run, () => pullNew(run, item, unbound));
      run.advance();
    }
    const indexedLocal = new Set(indexedPaths.values());
    for (const file of paced(
      await run.vault.list(),
      tier,
      (f) => f.path,
      (f) => f.size,
    )) {
      if (indexedLocal.has(file.path)) continue;
      await unlessVanished(run, () => pushNew(run, file.path));
      if (outgoing.has(file.path)) run.advance();
    }
  }

  const otherMode = listed ? await reencode(run, changes) : null;
  await run.index.setCursor({
    rev,
    listedAt: run.vanished ? 0 : listedAt,
    ...(unreadable.size > 0 && { unreadable: [...unreadable.keys()] }),
  });
  return {
    tooLarge: run.tooLarge,
    unreadable: [...unreadable].map(([rkey, path]) => ({ rkey, path })),
    otherMode,
  };
}

async function unlessVanished(run: Run, task: () => Promise<void>): Promise<boolean> {
  try {
    await task();
    return true;
  } catch (err) {
    if (!(err instanceof VanishedFile)) throw err;
    run.vanished = true;
    return false;
  }
}

function trackPaths(index: IndexStore, paths: Map<string, string | null>): IndexStore {
  return {
    entries: () => index.entries(),
    content: (rkey, hash) => index.content(rkey, hash),
    async put(entry, contents) {
      await index.put(entry, contents);
      paths.set(entry.rkey, entry.path);
    },
    async delete(rkey) {
      await index.delete(rkey);
      paths.delete(rkey);
    },
    cursor: () => index.cursor(),
    setCursor: (cursor) => index.setCursor(cursor),
  };
}

const TIER: Record<FileKind, number> = { markdown: 0, canvas: 1, base: 1, attachment: 2 };
const TIERS = [0, 1, 2];

function paced<T>(
  items: T[],
  tier: number,
  path: (item: T) => string,
  size: (item: T) => number,
): T[] {
  const inTier = items.filter((item) => TIER[fileKind(path(item))] === tier);
  return tier === TIER.attachment ? inTier.sort((a, b) => size(a) - size(b)) : inTier;
}

function contentSize(state: FileState): number {
  return "inline" in state.content ? state.content.inline.length : state.content.blob.size;
}

interface RemoteChanges {
  rev: string;
  changes: Map<string, RemoteOp[]>;
  listed: boolean;
  blind: boolean;
}

async function remoteChanges(
  remote: Remote,
  since: string | null,
  list: boolean,
  entries: IndexEntry[],
): Promise<RemoteChanges> {
  const from =
    since ??
    entries.flatMap((e) => (e.deleted && e.deletedAt ? [e.deletedAt] : [])).sort()[0] ??
    null;
  const delta = from === null ? null : await remote.changesSince(from);
  const history = new Map<string, RemoteOp[]>();
  if (delta && !delta.truncated) {
    for (const op of delta.ops) history.set(op.rkey, [...(history.get(op.rkey) ?? []), op]);
    if (!list) return { rev: delta.rev, changes: history, listed: false, blind: false };
  }
  const listing = await remote.listAll();
  const changes = new Map<string, RemoteOp[]>(
    entries.map((e) => [e.rkey, [{ type: "delete", rkey: e.rkey }]]),
  );
  for (const record of listing.records) changes.set(record.rkey, [{ type: "put", ...record }]);
  for (const [rkey, ops] of history) {
    const [state = { type: "delete", rkey }] = changes.get(rkey) ?? [];
    const last = ops.at(-1);
    if ((state.type === "delete" && last?.type === "delete") || samePayload(state, last)) {
      changes.set(rkey, ops);
    } else changes.set(rkey, [...ops, state]);
  }
  if (since !== null && delta && !delta.truncated)
    return { rev: delta.rev, changes, listed: true, blind: false };
  return { rev: listing.rev, changes, listed: true, blind: true };
}

function samePayload(a: RemoteOp, b: RemoteOp | undefined): boolean {
  if (a.type !== "put" || b?.type !== "put") return false;
  const [x, y] = [a.payload.bytes, b.payload.bytes];
  return x.length === y.length && x.every((byte, i) => byte === y[i]);
}

async function reconcileOnce(run: Run, entry: IndexEntry) {
  if (!run.unreconciled.delete(entry.rkey)) return;
  try {
    await unlessVanished(run, () => reconcile(run, entry, run.changes.get(entry.rkey) ?? []));
  } catch (err) {
    if (!(err instanceof UnreadableRecord)) throw err;
    run.unreadable.set(entry.rkey, entry.path);
  }
}

async function reconcile(run: Run, entry: IndexEntry, ops: RemoteOp[]) {
  if (entry.deleted) return confirmDelete(run, entry, ops);
  const { rkey } = entry;
  if (entry.path !== null && !run.localPaths.has(entry.path)) {
    if (entry.excluded) return run.restore.has(rkey) ? run.index.delete(rkey) : undefined;
    if (await run.vault.exists(entry.path)) return run.index.put({ ...entry, excluded: true });
  }
  const op = ops.at(-1);
  const { latest, tombstone } = await remoteHistory(run, ops, entry.base);
  const remote = op?.type === "put" && !tombstone ? latest : null;
  const theirs = op === undefined ? entry.base : remote;
  const local =
    entry.path !== null && run.localPaths.has(entry.path)
      ? await localVersion(run, entry.path, theirs === entry.base ? entry.base : null)
      : null;
  const base = await mergeBase(entry, local, latest);
  const unseenBeforeDelete = !same(latest, base) && (base !== entry.base || !same(local, base));
  if (local && latest && !remote && unseenBeforeDelete) {
    return combine(run, rkey, base, local, latest, { deleted: true });
  }
  if (local && entry.base && !theirs && !(tombstone && (await informed(entry.base, tombstone)))) {
    if (retired(run, tombstone)) return run.index.delete(rkey);
    return same(local, entry.base)
      ? reassert(run, rkey, entry.base)
      : push(run, rkey, local, entry.base);
  }
  const localChanged = !same(local, base);
  const remoteChanged = !same(theirs, base);

  if (local === null && theirs === null) return run.index.delete(rkey);
  if (!localChanged && !remoteChanged) {
    if (local && (entry.excluded || (entry.prior && op && !run.blind))) {
      await run.index.put({ rkey, path: entry.path, base });
    }
    return;
  }
  if (!remoteChanged) {
    if (local) return push(run, rkey, local, base);
    await run.index.put({ ...entry, path: null, deleted: true, deletedAt: run.rev });
    return putTombstone(run, entry);
  }
  if (local === null || !localChanged) {
    if (theirs) return pull(run, rkey, local, theirs);
    if (entry.path !== null) await run.vault.trashFile(entry.path);
    run.localPaths.delete(entry.path ?? "");
    return run.index.delete(rkey);
  }
  if (theirs === null)
    return retired(run, tombstone) ? run.index.delete(rkey) : push(run, rkey, local, base);
  return combine(run, rkey, base, local, theirs);
}

function retired(run: Run, tombstone: Tombstone | null): boolean {
  return !tombstone || run.now().getTime() - tombstone.deleted >= TOMBSTONE_GRACE / 2;
}

async function confirmDelete(run: Run, entry: IndexEntry, ops: RemoteOp[]) {
  const op = ops.at(-1);
  const theirs = op?.type === "put" ? await remoteVersion(run, op, entry.base) : null;
  if (theirs && !isTombstone(theirs) && !same(theirs, entry.base)) {
    const path = await place(run, null, theirs.path);
    await run.vault.write(path, (await loaded(run, entry.rkey, theirs)).data);
    if (path === theirs.path) return settle(run, entry.rkey, theirs);
    return push(run, entry.rkey, { ...theirs, path }, theirs);
  }
  if (op?.type === "delete" || (theirs && isTombstone(theirs))) return run.index.delete(entry.rkey);
  await putTombstone(run, entry);
}

async function putTombstone(run: Run, entry: IndexEntry) {
  if (!entry.base) return run.index.delete(entry.rkey);
  const [parent, ...ancestors] = await lineageAfter(entry.base);
  const tombstone: Tombstone = { deleted: run.now().getTime(), parent, ancestors };
  await run.remote.put(entry.rkey, await run.codec.encode(entry.rkey, tombstone));
}

async function informed(
  base: Base,
  { parent, ancestors = [] }: { parent: string | null; ancestors?: string[] },
) {
  const id = await versionId(base);
  return parent === id || ancestors.includes(id);
}

const ANCESTRY = 8;

async function lineageAfter(version: Version): Promise<[string, ...string[]]> {
  return [await versionId(version), ...(version.lineage ?? []).slice(0, ANCESTRY)];
}

async function remoteHistory(run: Run, ops: RemoteOp[], base: Base | null) {
  let tombstone: Tombstone | null = null;
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op.type !== "put") continue;
    const state = await remoteVersion(run, op, base);
    if (!isTombstone(state)) return { latest: state, tombstone };
    if (i === ops.length - 1) tombstone = state;
  }
  return { latest: null, tombstone };
}

async function mergeBase(
  entry: IndexEntry,
  local: Version | null,
  theirs: Version | null,
): Promise<Base | null> {
  const { base, prior } = entry;
  if (!base || !local || !theirs || same(theirs, base)) return base;
  const lineage = theirs.lineage ?? [];
  if (lineage.includes(await versionId(base))) return base;
  if (prior && lineage.includes(await versionId(prior))) return prior;
  return null;
}

async function combine(
  run: Run,
  rkey: string,
  base: Base | null,
  local: Version,
  theirs: Version,
  { deleted = false } = {},
) {
  const path = await place(run, local.path, theirs.path === base?.path ? local.path : theirs.path);
  const ours = await loaded(run, rkey, local);
  let { data } = await loaded(run, rkey, theirs);
  if (local.hash === theirs.hash || theirs.hash === base?.hash) data = ours.data;
  else if (local.hash !== base?.hash) {
    const baseData =
      base && fileKind(path) === "markdown" ? await run.index.content(rkey, base.hash) : null;
    const merged = baseData && mergeLines(baseData, ours.data, data);
    if (merged) data = merged;
    else {
      const copy = conflictCopyPath(path, run.deviceName, run.now(), run.localPaths);
      await run.vault.write(copy, ours.data);
      run.localPaths.add(copy);
    }
  }
  const result = await versionOf(path, data);
  if (result.hash !== local.hash) await run.vault.write(path, data);
  if (same(result, theirs) && !deleted) return settle(run, rkey, theirs);
  return push(run, rkey, result, theirs);
}

async function push(run: Run, rkey: string, version: Version, basedOn: Version | null) {
  await write(run, rkey, version, basedOn ? await lineageAfter(basedOn) : [], basedOn);
}

async function reassert(run: Run, rkey: string, base: Base) {
  await write(run, rkey, base, base.lineage ?? [], base);
}

async function write(
  run: Run,
  rkey: string,
  version: Version,
  lineage: string[],
  basedOn: Version | null,
) {
  const next = await loaded(run, rkey, version);
  const payload = await encodeFile(run, rkey, next.path, lineage, next.data);
  if (!payload) return;
  await run.remote.put(rkey, payload);
  const { path, hash, data } = next;
  const record = await recordHash(payload);
  await settle(run, rkey, { path, hash, data, record, lineage }, basedOn);
}

async function pull(run: Run, rkey: string, local: Version | null, theirs: Version) {
  const path = await place(run, local?.path ?? null, theirs.path);
  if (local?.hash !== theirs.hash)
    await run.vault.write(path, (await loaded(run, rkey, theirs)).data);
  if (path === theirs.path) return settle(run, rkey, theirs);
  return push(run, rkey, { ...theirs, path }, theirs);
}

async function place(run: Run, from: string | null, to: string): Promise<string> {
  if (from === to) return to;
  const unreconciledAt = (at: string) => [...run.unreconciled.values()].find((e) => e.path === at);
  const holder = unreconciledAt(to);
  if (holder) await reconcileOnce(run, holder);
  if (from !== null) run.localPaths.delete(from);
  const unlisted = new Set<string>();
  const taken = { has: (path: string) => run.localPaths.has(path) || unlisted.has(path) };
  let path = availablePath(to, taken);
  for (;;) {
    const claimant = path === to ? undefined : unreconciledAt(path);
    if (claimant) await reconcileOnce(run, claimant);
    if (claimant && taken.has(path)) path = availablePath(to, taken);
    else if (path !== from && (await run.vault.exists(path))) {
      unlisted.add(path);
      path = availablePath(to, taken);
    } else break;
  }
  if (from !== null && from !== path) await run.renames.rename(from, path);
  run.localPaths.add(path);
  return path;
}

async function settle(run: Run, rkey: string, agreed: Version, prior: Version | null = null) {
  const base = stored(agreed);
  const contents = [agreed, prior].flatMap((v) =>
    v?.data && fileKind(v.path) === "markdown" ? [{ hash: v.hash, data: v.data }] : [],
  );
  await run.index.put(
    { rkey, path: base.path, base, ...(prior && { prior: stored(prior) }) },
    contents,
  );
}

function stored({ path, hash, record, lineage }: Version): Base {
  return {
    path,
    hash,
    ...(record !== undefined && { record }),
    ...(lineage?.length && { lineage }),
  };
}

async function loaded(run: Run, rkey: string, version: Version): Promise<Loaded> {
  if (version.data) return { ...version, data: version.data };
  const kept = await run.index.content(rkey, version.hash);
  if (kept) return { ...version, data: kept };
  for (const read of [() => localData(run, version.path), () => remoteData(run, rkey)]) {
    const data = await read();
    if (data && (await sha256Hex(data)) === version.hash) return { ...version, data };
  }
  throw new Error(`No copy of ${version.path} matches its Base`);
}

async function localData(run: Run, path: string): Promise<Uint8Array | null> {
  return run.localPaths.has(path) ? run.vault.read(path) : null;
}

async function remoteData(run: Run, rkey: string): Promise<Uint8Array | null> {
  const op = run.changes.get(rkey)?.at(-1);
  if (op?.type !== "put") return null;
  const state = await decode(run, op);
  return isTombstone(state) ? null : (await stateVersion(run, op, state)).data;
}

async function pullNew(run: Run, { op, state }: Incoming, unbound: Set<string>) {
  const theirs = await stateVersion(run, op, state);
  if (!run.vault.covers(theirs.path, theirs.data)) return;
  if (unbound.delete(theirs.path)) return rebind(run, op.rkey, theirs);
  if (!run.localPaths.has(theirs.path) && (await run.vault.exists(theirs.path))) return;
  return pull(run, op.rkey, null, theirs);
}

async function restorable(
  { vault, index }: SyncPorts,
  entries: IndexEntry[],
  localPaths: Set<string>,
): Promise<Set<string>> {
  const rkeys = new Set<string>();
  for (const { rkey, path, base, excluded } of entries) {
    if (!excluded || path === null || localPaths.has(path)) continue;
    if (base && !vault.covers(path, (await index.content(rkey, base.hash)) ?? new Uint8Array()))
      continue;
    if (!(await vault.exists(path))) rkeys.add(rkey);
  }
  return rkeys;
}

async function reencode(run: Run, changes: Map<string, RemoteOp[]>): Promise<number> {
  const left = new Set<string>();
  for (const [rkey, ops] of changes) {
    const op = ops.at(-1);
    if (op?.type !== "put" || run.unreadable.has(rkey)) continue;
    if (!run.indexedPaths.has(rkey) && (await tidyTombstone(run, op))) continue;
    if (!run.codec.owns(op.payload)) left.add(rkey);
  }
  for (const { rkey, path, base, excluded } of await run.index.entries()) {
    const op = changes.get(rkey)?.at(-1);
    if (op?.type !== "put" || !base || excluded || path !== base.path || !left.has(rkey)) continue;
    if (base.record && base.record !== (await recordHash(op.payload))) continue;
    if (await unlessVanished(run, () => reassert(run, rkey, base))) left.delete(rkey);
  }
  return left.size;
}

const TOMBSTONE_GRACE = 30 * 24 * 60 * 60 * 1000;

async function tidyTombstone(run: Run, op: PutOp): Promise<boolean> {
  let state: FileState | Tombstone;
  try {
    state = await decode(run, op);
  } catch (err) {
    if (err instanceof UnreadableRecord) return false;
    throw err;
  }
  if (!isTombstone(state)) return false;
  if (run.now().getTime() - state.deleted >= TOMBSTONE_GRACE) await run.remote.delete(op.rkey);
  else if (!run.codec.owns(op.payload))
    await run.remote.put(op.rkey, await run.codec.encode(op.rkey, state));
  return true;
}

function unboundPaths(run: Run): Set<string> {
  const bound = new Set(run.indexedPaths.values());
  return new Set([...run.localPaths].filter((path) => !bound.has(path)));
}

async function rebind(run: Run, rkey: string, theirs: Loaded) {
  const local = await versionOf(theirs.path, await run.vault.read(theirs.path));
  if (local.hash === theirs.hash) return settle(run, rkey, theirs);
  const copy = conflictCopyPath(theirs.path, run.deviceName, run.now(), run.localPaths);
  await run.vault.write(copy, theirs.data);
  run.localPaths.add(copy);
  await run.index.put({ rkey, path: theirs.path, base: null });
  await push(run, rkey, local, theirs);
}

async function pushNew(run: Run, path: string) {
  const data = await run.vault.read(path);
  const rkey = newNoteId();
  const payload = await encodeFile(run, rkey, path, [], data);
  if (!payload) return;
  await run.index.put({ rkey, path, base: null });
  await run.remote.put(rkey, payload);
  await settle(run, rkey, { ...(await versionOf(path, data)), record: await recordHash(payload) });
}

type RemoteVersion = Loaded & { lineage: string[] };

async function remoteVersion(
  run: Run,
  op: PutOp,
  base: Base | null,
): Promise<Version | RemoteVersion | Tombstone> {
  if (base?.record && base.record === (await recordHash(op.payload))) return base;
  const state = await decode(run, op);
  return isTombstone(state) ? state : stateVersion(run, op, state);
}

class UnreadableRecord extends Error {
  constructor(
    readonly rkey: string,
    cause: unknown,
  ) {
    super(`Couldn't read record ${rkey}`, { cause });
  }
}

async function decode(
  { codec, vault }: Pick<SyncPorts, "codec" | "vault">,
  op: PutOp,
): Promise<FileState | Tombstone> {
  let state: FileState | Tombstone;
  try {
    state = await codec.decode(op.rkey, op.payload);
  } catch (err) {
    throw new UnreadableRecord(op.rkey, err);
  }
  if (!isTombstone(state) && !vault.allows(state.path)) {
    throw new UnreadableRecord(op.rkey, new Error(`Unsafe path: ${state.path}`));
  }
  return state;
}

async function stateVersion(run: Run, op: PutOp, state: FileState): Promise<RemoteVersion> {
  const data = await fileData(run, op.rkey, state);
  const { path, hash } = await versionOf(state.path, data);
  const lineage = state.parent === null ? [] : [state.parent, ...(state.ancestors ?? [])];
  return { path, data, hash, record: await recordHash(op.payload), lineage };
}

function recordHash(payload: Payload): Promise<string> {
  return sha256Hex(payload.bytes);
}

const INLINE_LIMIT = 64 * 1024;

async function encodeFile(
  run: Run,
  rkey: string,
  path: string,
  [parent, ...ancestors]: string[],
  data: Uint8Array,
): Promise<Payload | null> {
  const state: FileState = {
    path,
    kind: fileKind(path),
    parent: parent ?? null,
    ancestors,
    content: { inline: data },
  };
  const inline = await run.codec.encode(rkey, state);
  if (inline.bytes.length <= INLINE_LIMIT) return inline;
  const limit = await run.remote.blobLimit();
  const sealed = data.length > limit ? null : await run.codec.sealBlob(rkey, data);
  if (!sealed || sealed.length > limit) {
    run.tooLarge.push(path);
    return null;
  }
  const blob = await run.remote.putBlob(sealed);
  return run.codec.encode(rkey, { ...state, content: { blob } });
}

async function fileData(run: Run, rkey: string, state: FileState): Promise<Uint8Array> {
  if ("inline" in state.content) return state.content.inline;
  const sealed = await run.remote.getBlob(state.content.blob);
  try {
    return await run.codec.openBlob(rkey, sealed);
  } catch (err) {
    throw new UnreadableRecord(rkey, err);
  }
}

async function localVersion(run: Run, path: string, base: Base | null): Promise<Version> {
  const file = run.files.get(path);
  const known = run.hashes.get(path);
  if (
    base &&
    file &&
    known?.hash === base.hash &&
    known.size === file.size &&
    known.mtime === file.mtime
  ) {
    return { path, hash: base.hash };
  }
  const local = await versionOf(path, await run.vault.read(path));
  if (file) run.hashes.set(path, { size: file.size, mtime: file.mtime, hash: local.hash });
  return local;
}

async function versionOf(path: string, data: Uint8Array): Promise<Loaded> {
  return { path, data, hash: await sha256Hex(data) };
}

async function versionId({ path, hash }: Base): Promise<string> {
  return sha256Hex(JSON.stringify([path, hash]));
}

function same(a: Base | null, b: Base | null): boolean {
  return a === b || (a !== null && b !== null && a.path === b.path && a.hash === b.hash);
}

const RKEY_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

function newNoteId(): string {
  return [...crypto.getRandomValues(new Uint8Array(13))]
    .map((b) => RKEY_ALPHABET[b % RKEY_ALPHABET.length])
    .join("");
}
