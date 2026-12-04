import { expect, test } from "bun:test";
import { PlainCodec } from "../codec/plain";
import { MemoryIndexStore } from "../indexStore/memory";
import { MemoryRemote } from "../remote/memory";
import type { BlobRef, Payload, RemoteChanges, RemoteListing } from "../remote/remote";
import { MemoryVault } from "../vault/memory";
import { createSyncEngine, type SyncStatus } from "./engine";
import { simulatedDevice } from "./simulation";

const text = (s: string) => new TextEncoder().encode(s);
const plain = (b: Uint8Array) => new TextDecoder().decode(b);
const HOUR = 3_600_000;
const KiB = 1024;
const bytes = (size: number) => new Uint8Array(size).fill(7);

class ObservedRemote extends MemoryRemote {
  onListing: () => void = () => {};

  override async changesSince(rev: string): Promise<RemoteChanges> {
    this.onListing();
    return super.changesSince(rev);
  }

  override async listAll(): Promise<RemoteListing> {
    this.onListing();
    return super.listAll();
  }
}

test("rapid triggers coalesce into runs that never overlap and miss no change", async () => {
  const remote = new ObservedRemote();
  const a = simulatedDevice(remote, "A");
  const b = simulatedDevice(remote, "B");
  const events: string[] = [];
  a.engine.onStatus((status) => {
    if (status.state !== "syncing") events.push(status.state);
  });
  let midRun: Promise<void>[] = [];
  remote.onListing = () => {
    events.push("listing");
    remote.onListing = () => events.push("listing");
    midRun = [0, 1, 2].map(async () => {
      await a.vault.write("during.md", text("Written mid-run.\n"));
      await a.engine.run("change");
    });
  };

  await a.vault.write("before.md", text("Written before.\n"));
  await Promise.all(
    ["open", "change", "change", "interval", "manual"].map((r) => a.engine.run(r as "change")),
  );
  await Promise.all(midRun);
  remote.onListing = () => {};
  await b.engine.run("manual");

  expect(events).toEqual(["listing", "idle", "listing", "idle"]);
  expect((await b.vault.list()).map((f) => f.path)).toEqual(["before.md", "during.md"]);
});

class CutLogRemote extends MemoryRemote {
  cutNext = false;

  override async changesSince(rev: string): Promise<RemoteChanges> {
    const changes = await super.changesSince(rev);
    if (!this.cutNext || changes.truncated) return changes;
    this.cutNext = false;
    return { ...changes, ops: [] };
  }
}

test("the periodic full reconcile catches a change a cut log dropped", async () => {
  const remote = new CutLogRemote();
  const a = simulatedDevice(remote, "A");
  let clock = Date.parse("2026-12-03T09:00:00Z");
  const b = {
    vault: new MemoryVault(),
    index: new MemoryIndexStore(),
  };
  const engine = createSyncEngine(
    { ...b, remote, codec: new PlainCodec() },
    { deviceName: () => "B", now: () => new Date(clock) },
  );
  await a.vault.write("note.md", text("First.\n"));
  await a.engine.run("manual");
  await engine.run("open");

  await a.vault.write("note.md", text("Second.\n"));
  await a.engine.run("change");
  remote.cutNext = true;
  await engine.run("interval");
  clock += 2 * HOUR;
  await engine.run("interval");
  expect(plain(await b.vault.read("note.md"))).toBe("First.\n");

  clock += 23 * HOUR;
  await engine.run("interval");
  expect(plain(await b.vault.read("note.md"))).toBe("Second.\n");
});

class InterruptedRemote extends MemoryRemote {
  puts: string[] = [];
  blobReads = 0;
  crashBeforePut = 0;

  override async put(rkey: string, payload: Payload) {
    if (--this.crashBeforePut === 0) throw new Error("app closed");
    this.puts.push(rkey);
    await super.put(rkey, payload);
  }

  override async getBlob(ref: BlobRef) {
    this.blobReads++;
    return super.getBlob(ref);
  }
}

test("an interrupted initial sync sends notes first and resumes where it stopped", async () => {
  const remote = new InterruptedRemote();
  const a = simulatedDevice(remote, "A");
  const b = simulatedDevice(remote, "B");
  const files: Record<string, Uint8Array> = {
    "0-board.canvas": text("{}"),
    "a-large.pdf": bytes(200 * KiB),
    "b-small.png": bytes(70 * KiB),
    "c-mid.jpg": bytes(90 * KiB),
    "notes/x.md": text("# X\n"),
    "table.base": text("views: []\n"),
    "y.md": text("# Y\n"),
  };
  for (const [path, data] of Object.entries(files)) await a.vault.write(path, data);
  const progress: string[] = [];
  a.engine.onStatus((status: SyncStatus) => {
    if (status.state === "syncing") progress.push(`${status.done}/${status.total}`);
  });

  remote.crashBeforePut = 6;
  await expect(a.engine.run("open")).rejects.toThrow("app closed");
  const firstRun = progress.splice(0);
  await a.engine.run("open");

  const pathOf = new Map((await a.index.entries()).map((e) => [e.rkey, e.path]));
  expect(remote.puts.map((rkey) => pathOf.get(rkey))).toEqual([
    "notes/x.md",
    "y.md",
    "0-board.canvas",
    "table.base",
    "b-small.png",
    "c-mid.jpg",
    "a-large.pdf",
  ]);
  expect(firstRun.at(-1)).toBe("5/7");
  expect(progress.at(-1)).toBe("2/2");
  expect(remote.blobReads).toBe(0);

  await b.engine.run("open");
  expect((await b.vault.list()).map((f) => f.path)).toEqual(Object.keys(files));
  expect(await b.vault.read("a-large.pdf")).toEqual(files["a-large.pdf"]);
});
