import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { type Codec, isTombstone } from "../codec/codec";
import { EncryptingCodec } from "../codec/encrypting";
import { PlainCodec } from "../codec/plain";
import { MemoryIndexStore } from "../indexStore/memory";
import { MemoryRemote } from "../remote/memory";
import type { BlobRef, Payload, Remote } from "../remote/remote";
import { MemoryVault } from "../vault/memory";
import { createSyncEngine, type SyncEngine, type SyncReason } from "./engine";

const RUNS = Number(process.env.FC_RUNS ?? 300);
const PATHS = ["a.md", "b.md", "c.md", "notes/d.md", "notes/e.md", "f.txt"];
const HOUR = 60 * 60 * 1000;
const NAMES = ["A", "B", "C"];

const text = (s: string) => new TextEncoder().encode(s);
const plain = (b: Uint8Array) => new TextDecoder().decode(b);
const tokensIn = (content: string) => content.match(/t\d+/g) ?? [];

interface Call {
  kind: keyof Remote;
  op: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

class Link implements Remote {
  waiting: Call | null = null;
  crash: { in: number; after: boolean } | null = null;
  offline = 0;

  constructor(
    private readonly remote: Remote,
    private readonly wake: () => void,
  ) {}

  put(rkey: string, payload: Payload) {
    return this.call("put", () => this.remote.put(rkey, payload));
  }
  delete(rkey: string) {
    return this.call("delete", () => this.remote.delete(rkey));
  }
  changesSince(rev: string) {
    return this.call("changesSince", () => this.remote.changesSince(rev));
  }
  listAll() {
    return this.call("listAll", () => this.remote.listAll());
  }
  blobLimit() {
    return this.call("blobLimit", () => this.remote.blobLimit());
  }
  putBlob(data: Uint8Array) {
    return this.call("putBlob", () => this.remote.putBlob(data));
  }
  getBlob(ref: BlobRef) {
    return this.call("getBlob", () => this.remote.getBlob(ref));
  }

  async release() {
    const call = this.waiting;
    if (!call) return;
    this.waiting = null;
    const crash = this.crash && --this.crash.in <= 0 ? this.crash : null;
    if (crash) this.crash = null;
    try {
      if (this.offline > 0 && this.offline--) throw new Error("offline");
      if (crash && !crash.after) throw new Error("crashed before the call");
      const result = await call.op();
      if (crash) throw new Error("crashed after the call");
      call.resolve(result);
    } catch (error) {
      call.reject(error);
    }
  }

  private call<T>(kind: keyof Remote, op: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiting = { kind, op, resolve: resolve as (value: unknown) => void, reject };
      this.wake();
    });
  }
}

class Device {
  vault = new MemoryVault();
  index = new MemoryIndexStore();
  link: Link;
  engine: SyncEngine;
  running: Promise<void> | null = null;
  failure: Error | null = null;
  diesOnCrash = false;
  private startedAt = 0;
  private waiter: (() => void) | null = null;

  constructor(
    readonly name: string,
    remote: Remote,
    private readonly codec: () => Codec,
    private readonly clock: () => number,
  ) {
    this.link = new Link(remote, () => this.wake());
    this.engine = this.start();
  }

  sync(reason: SyncReason) {
    if (this.running) return;
    this.startedAt = this.clock();
    this.failure = null;
    this.running = this.engine
      .run(reason)
      .catch((error: Error) => {
        this.failure = error;
        if (this.diesOnCrash) this.restart();
      })
      .finally(() => {
        this.running = null;
        this.wake();
      });
  }

  async step() {
    await this.settled();
    await this.link.release();
  }

  async idle() {
    while (this.running) await this.step();
  }

  async holdBefore(kind: keyof Remote) {
    for (;;) {
      await this.settled();
      if (!this.running || this.link.waiting?.kind === kind) return;
      await this.link.release();
    }
  }

  async syncAlone() {
    await this.idle();
    this.sync("manual");
    await this.idle();
  }

  async run(reason: SyncReason) {
    this.sync(reason);
    await this.idle();
    if (this.failure) throw this.failure;
  }

  restart() {
    void this.engine.dispose();
    this.engine = this.start();
  }

  async flush() {
    await this.idle();
    this.link.crash = null;
    this.link.offline = 0;
    await this.run("manual");
    await this.run("manual");
  }

  async wipe() {
    await this.flush();
    this.index = new MemoryIndexStore();
    this.restart();
  }

  async files(): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    for (const { path } of await this.vault.list())
      files.set(path, plain(await this.vault.read(path)));
    return files;
  }

  private start() {
    return createSyncEngine(
      { vault: this.vault, remote: this.link, index: this.index, codec: this.codec() },
      { deviceName: () => this.name, now: () => new Date(this.startedAt) },
    );
  }

  private async settled() {
    while (this.running && !this.link.waiting)
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
  }

  private wake() {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }
}

class World {
  remote = new MemoryRemote();
  now = new Date(2026, 11, 3).getTime();
  devices: Device[];
  written = new Set<string>();
  deliberatelyDeleted = new Set<string>();
  interleave: number[] = [];

  constructor(count: number, codec: () => Codec) {
    this.devices = NAMES.slice(0, count).map(
      (name) => new Device(name, this.remote, codec, () => this.now),
    );
  }

  async finish(d: number) {
    const device = this.devices[d];
    for (let i = 0; device.running; i++) {
      await device.step();
      const other = this.interleave[i % Math.max(this.interleave.length, 1)];
      if (other !== undefined) await this.devices[other].step();
    }
  }

  async quiesce(): Promise<boolean> {
    for (const device of this.devices) {
      device.link.crash = null;
      device.link.offline = 0;
      await device.idle();
    }
    for (let round = 0; round < 8; round++) {
      const before = (await this.remote.listAll()).rev;
      for (const device of this.devices) await device.run("manual");
      if ((await this.remote.listAll()).rev === before) return true;
    }
    return false;
  }

  async resetLog() {
    await this.quiesce();
    this.remote.resetLog();
  }

  token() {
    const t = `t${this.written.size}`;
    this.written.add(t);
    return `${t}\n`;
  }
}

type Cmd = fc.AsyncCommand<object, World>;
type Act = { label: string; run: (world: World) => Promise<void> };

const act = (label: string, run: (world: World) => Promise<void>): Act => ({ label, run });

const local = (
  d: number,
  label: string,
  edit: (device: Device, world: World, files: Map<string, string>) => Promise<void>,
) =>
  act(`${NAMES[d]}: ${label}`, async (world) => {
    const device = world.devices[d];
    await world.finish(d);
    await edit(device, world, await device.files());
  });

const nth = <T>(items: T[], n: number): T | undefined => items[n % Math.max(items.length, 1)];
const free = (files: Map<string, string>) => PATHS.filter((p) => !files.has(p));

async function editIfPresent(device: Device, world: World, path: string) {
  await device.idle();
  const content = (await device.files()).get(path);
  if (content !== undefined) await device.vault.write(path, text(`${world.token()}${content}`));
}

async function deleteIfPresent(device: Device, world: World, path: string) {
  await device.idle();
  const content = (await device.files()).get(path);
  if (content === undefined) return;
  for (const t of tokensIn(content)) world.deliberatelyDeleted.add(t);
  await device.vault.trashFile(path);
}

const staleDelete = (d: number, w: number, slot: number, edits: number) =>
  act(
    `${NAMES[d]}: delete file ${slot} from a view ${NAMES[w]} edits ${edits} times`,
    async (world) => {
      const [deleter, writer] = [world.devices[d], world.devices[w]];
      if (deleter === writer) return;
      const path = nth([...(await deleter.files()).keys()], slot);
      if (!path) return;
      await deleteIfPresent(deleter, world, path);
      deleter.sync("manual");
      await deleter.holdBefore("put");
      for (let i = 0; i < edits; i++) {
        await editIfPresent(writer, world, path);
        await writer.syncAlone();
        await writer.syncAlone();
      }
      await deleter.idle();
    },
  );

const vanishMidRun = (d: number, slot: number, calls: number) =>
  act(`${NAMES[d]}: delete file ${slot} after call ${calls} of a sync`, async (world) => {
    const target = world.devices[d];
    await world.finish(d);
    target.link.crash = null;
    target.link.offline = 0;
    target.sync("manual");
    for (let i = 0; i < calls; i++) await target.step();
    const files = await target.files();
    const path = nth([...files.keys()], slot);
    if (path) {
      for (const t of tokensIn(files.get(path) ?? "")) world.deliberatelyDeleted.add(t);
      await target.vault.trashFile(path);
    }
    await target.idle();
    expect(target.failure).toBeNull();
  });

const siblingRace = (slot: number, turn: number) =>
  act(`file ${slot}: sibling writes, the losing one deleted (turn ${turn})`, async (world) => {
    if (world.devices.length < 3) return;
    const [late, early, deleter] = [0, 1, 2].map((i) => world.devices[(i + turn) % 3]);
    const path = nth([...(await late.files()).keys()], slot);
    if (!path) return;
    await editIfPresent(late, world, path);
    late.sync("manual");
    await late.holdBefore("put");
    await editIfPresent(early, world, path);
    await early.syncAlone();
    await deleter.syncAlone();
    await deleteIfPresent(deleter, world, path);
    deleter.sync("manual");
    await deleter.holdBefore("put");
    await late.idle();
    await late.syncAlone();
    await deleter.idle();
  });

function acts(count: number): [number, fc.Arbitrary<Act>][] {
  const device = fc.nat({ max: count - 1 });
  const slot = fc.nat({ max: 5 });
  return [
    [
      8,
      fc.tuple(device, slot).map(([d, to]) =>
        local(d, `write new file ${to}`, async ({ vault }, world, files) => {
          const path = nth(free(files), to);
          if (path) await vault.write(path, text(world.token()));
        }),
      ),
    ],
    [
      12,
      fc.tuple(device, slot, fc.nat({ max: 8 })).map(([d, file, at]) =>
        local(d, `edit file ${file} at line ${at}`, async ({ vault }, world, files) => {
          const path = nth([...files.keys()], file);
          if (!path) return;
          const lines = (files.get(path) ?? "").split(/(?<=\n)/).filter((l) => l !== "");
          lines.splice(at % (lines.length + 1), 0, world.token());
          await vault.write(path, text(lines.join("")));
        }),
      ),
    ],
    [
      4,
      fc.tuple(device, slot, slot).map(([d, file, to]) =>
        local(d, `rename file ${file} to free path ${to}`, async ({ vault }, _world, files) => {
          const [from, path] = [nth([...files.keys()], file), nth(free(files), to)];
          if (from && path) await vault.rename(from, path);
        }),
      ),
    ],
    [
      4,
      fc.tuple(device, slot).map(([d, file]) =>
        local(d, `delete file ${file}`, async ({ vault }, world, files) => {
          const path = nth([...files.keys()], file);
          if (!path) return;
          for (const t of tokensIn(files.get(path) ?? "")) world.deliberatelyDeleted.add(t);
          await vault.trashFile(path);
        }),
      ),
    ],
    [
      3,
      fc.tuple(device, slot, slot).map(([d, file, to]) =>
        local(d, `duplicate file ${file} to free path ${to}`, async ({ vault }, world, files) => {
          const [from, path] = [nth([...files.keys()], file), nth(free(files), to)];
          if (from && path) await vault.write(path, text(`${files.get(from)}${world.token()}`));
        }),
      ),
    ],
    [
      20,
      device.map((d) =>
        act(`${NAMES[d]}: start a sync`, async (world) => world.devices[d].sync("manual")),
      ),
    ],
    [
      1,
      device.map((d) =>
        act(`${NAMES[d]}: start a rescan`, async (world) => world.devices[d].sync("rescan")),
      ),
    ],
    [3, device.map((d) => act(`${NAMES[d]}: finish its run`, async (world) => world.finish(d)))],
    [
      4,
      fc.tuple(device, fc.integer({ min: 1, max: 3 })).map(([d, runs]) =>
        act(`${NAMES[d]}: sync ${runs} times while the others wait`, async (world) => {
          for (let i = 0; i < runs; i++) await world.devices[d].syncAlone();
        }),
      ),
    ],
    [
      2,
      fc
        .tuple(device, fc.integer({ min: 1, max: 6 }), fc.boolean(), fc.boolean())
        .map(([d, n, after, dies]) =>
          act(
            `${NAMES[d]}: sync, crashing ${after ? "after" : "before"} call ${n}${dies ? " and restarting" : ""}`,
            async (world) => {
              const target = world.devices[d];
              await world.finish(d);
              target.link.crash = { in: n, after };
              target.diesOnCrash = dies;
              target.sync("manual");
            },
          ),
        ),
    ],
    [
      2,
      fc.tuple(device, fc.integer({ min: 1, max: 12 })).map(([d, calls]) =>
        act(`${NAMES[d]}: go offline for ${calls} calls`, async (world) => {
          world.devices[d].link.offline = calls;
        }),
      ),
    ],
    [1, device.map((d) => local(d, "restart the app", async (target) => target.restart()))],
    [
      1,
      device.map((d) => local(d, "reinstall with a wiped index", async (target) => target.wipe())),
    ],
    [
      5,
      fc.integer({ min: 1, max: 30 }).map((hours) =>
        act(`advance the clock ${hours} h`, async (world) => {
          world.now += hours * HOUR;
        }),
      ),
    ],
    [
      1,
      fc.integer({ min: 25, max: 35 }).map((days) =>
        act(`advance the clock ${days} days`, async (world) => {
          world.now += days * 24 * HOUR;
        }),
      ),
    ],
    [
      2,
      fc
        .tuple(device, device, slot, fc.integer({ min: 1, max: 3 }))
        .map(([d, w, file, edits]) => staleDelete(d, w, file, edits)),
    ],
    [2, fc.tuple(slot, fc.nat({ max: 2 })).map(([file, turn]) => siblingRace(file, turn))],
    [
      3,
      fc
        .tuple(device, slot, fc.nat({ max: 8 }))
        .map(([d, file, calls]) => vanishMidRun(d, file, calls)),
    ],
    [1, fc.constant(act("the host resets its op log", async (world) => world.resetLog()))],
  ];
}

function commands(count: number): fc.Arbitrary<Cmd> {
  const background = fc.array(fc.nat({ max: count - 1 }), { minLength: 1, maxLength: 6 });
  const weighted = acts(count).map(([weight, arbitrary]) => ({ weight, arbitrary }));
  return fc.tuple(background, fc.oneof(...weighted)).map(([released, { label, run }]) => ({
    check: () => true,
    run: async (_model, world) => {
      for (const d of released) await world.devices[d].step();
      world.interleave = released;
      await run(world);
    },
    toString: () => `[release ${released.map((d) => NAMES[d]).join("")}] ${label}`,
  }));
}

async function converges(world: World, codec: Codec) {
  expect(await world.quiesce()).toBe(true);

  const reference = await world.devices[0].files();
  for (const device of world.devices) expect(await device.files()).toEqual(reference);

  const records = new Map<string, string>();
  for (const { rkey, payload } of (await world.remote.listAll()).records) {
    const state = await codec.decode(rkey, payload);
    if (isTombstone(state)) continue;
    expect(records.has(state.path)).toBe(false);
    records.set(state.path, "inline" in state.content ? plain(state.content.inline) : "");
  }
  expect(records).toEqual(reference);

  const surviving = new Set([...reference.values()].flatMap(tokensIn));
  const lost = [...world.written].filter(
    (t) => !surviving.has(t) && !world.deliberatelyDeleted.has(t),
  );
  expect(lost).toEqual([]);
}

const scenario = fc.integer({ min: 2, max: 3 }).chain((count) =>
  fc.tuple(
    fc.constant(count),
    fc.commands([commands(count)], {
      maxCommands: 120,
      size: "max",
      replayPath: process.env.FC_REPLAY,
    }),
  ),
);

const vaultKey = crypto.getRandomValues(new Uint8Array(32));
const codecs: [string, () => Codec][] = [
  ["plain", () => new PlainCodec()],
  ["encrypting", () => new EncryptingCodec(vaultKey, "vault-1")],
];

describe.each(codecs)("%s codec", (_name, codec) => {
  test("concurrent edits, renames, deletes, duplicates, crashes and offline devices converge without loss", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ([count, cmds]) => {
        const world = new World(count, codec);
        await fc.asyncModelRun(() => ({ model: {}, real: world }), cmds);
        await converges(world, codec());
      }),
      {
        numRuns: RUNS,
        ...(process.env.FC_SEED && { seed: Number(process.env.FC_SEED) }),
        ...(process.env.FC_PATH && { path: process.env.FC_PATH }),
      },
    );
  }, 600_000);
});
