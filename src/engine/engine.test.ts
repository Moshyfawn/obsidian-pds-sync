import { describe, expect, test } from "bun:test";
import { type Codec, isTombstone } from "../codec/codec";
import { EncryptingCodec } from "../codec/encrypting";
import { MixedCodec } from "../codec/mixed";
import { PlainCodec } from "../codec/plain";
import { MemoryRemote } from "../remote/memory";
import type { Payload } from "../remote/remote";
import { createSyncEngine, type SyncStatus } from "./engine";
import { isConflictCopy } from "./merge";
import { simulatedDevice } from "./simulation";

const text = (s: string) => new TextEncoder().encode(s);
const plain = (b: Uint8Array) => new TextDecoder().decode(b);

type Device = ReturnType<typeof simulatedDevice>;

const paths = async (device: Device) => (await device.vault.list()).map((f) => f.path);
const contents = async (device: Device, path: string) => plain(await device.vault.read(path));
const rkeys = async (remote: MemoryRemote) => (await remote.listAll()).records.map((r) => r.rkey);
const livePaths = async (remote: MemoryRemote, codec: Codec) => {
  const states = await Promise.all(
    (await remote.listAll()).records.map((r) => codec.decode(r.rkey, r.payload)),
  );
  return states.flatMap((state) => (isTombstone(state) ? [] : [state.path]));
};

const KiB = 1024;
const randomBytes = (size: number) => {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 64 * KiB) crypto.getRandomValues(out.subarray(i, i + 64 * KiB));
  return out;
};
const longNote = (lines: number) =>
  Array.from({ length: lines }, (_, i) => `Line ${i} of a long note.\n`).join("");

class CountingRemote extends MemoryRemote {
  uploads = 0;

  override async putBlob(data: Uint8Array) {
    this.uploads++;
    return super.putBlob(data);
  }
}

class CrashingRemote extends MemoryRemote {
  crash: "before put" | "after put" | null = null;

  override async put(rkey: string, payload: Payload) {
    const crash = this.crash;
    this.crash = null;
    if (crash === "before put") throw new Error("crashed before the put");
    await super.put(rkey, payload);
    if (crash === "after put") throw new Error("crashed after the put");
  }
}

const vaultKey = crypto.getRandomValues(new Uint8Array(32));
const codecs: [string, () => Codec][] = [
  ["plain", () => new PlainCodec()],
  ["encrypting", () => new EncryptingCodec(vaultKey, "vault-1")],
];

describe.each(codecs)("%s codec", (_name, codec) => {
  const newDevice = (remote: MemoryRemote, name: string, rules?: (path: string) => boolean) =>
    simulatedDevice(remote, name, codec(), rules, ".obsidian");

  test("non-overlapping concurrent edits merge without a conflict copy", async () => {
    const remote = new MemoryRemote();
    const a = newDevice(remote, "A");
    const b = newDevice(remote, "B");
    await a.vault.write("plan.md", text("# Plan\n\nIntro.\n\nMiddle.\n\nOutro.\n"));
    await a.engine.run("manual");
    await b.engine.run("manual");

    await a.vault.write("plan.md", text("# Plan\n\nIntro by A.\n\nMiddle.\n\nOutro.\n"));
    await b.vault.write("plan.md", text("# Plan\n\nIntro.\n\nMiddle.\n\nOutro by B.\n"));
    await a.engine.run("manual");
    await b.engine.run("manual");
    await a.engine.run("manual");

    const merged = "# Plan\n\nIntro by A.\n\nMiddle.\n\nOutro by B.\n";
    for (const device of [a, b]) {
      expect(await paths(device)).toEqual(["plan.md"]);
      expect(await contents(device, "plan.md")).toBe(merged);
    }
    expect((await remote.listAll()).records).toHaveLength(1);
  });

  test("a device's own writes never produce a conflict copy", async () => {
    const remote = new MemoryRemote();
    const a = newDevice(remote, "A");
    const b = newDevice(remote, "B");

    await a.vault.write("log.md", text("one\n"));
    await a.engine.run("change");
    await a.vault.write("log.md", text("one\ntwo\n"));
    await Promise.all([a.engine.run("change"), a.engine.run("change")]);
    await a.vault.write("log.md", text("one\ntwo\nthree\n"));
    await a.engine.run("change");
    await b.engine.run("open");
    await b.vault.write("log.md", text("one\ntwo\nthree\nfour\n"));
    await b.engine.run("change");
    await a.engine.run("interval");
    await a.vault.write("log.md", text("one\ntwo\nthree\nfour\nfive\n"));
    await Promise.all([a.engine.run("change"), b.engine.run("interval"), a.engine.run("manual")]);
    await b.engine.run("manual");

    for (const device of [a, b]) {
      expect(await paths(device)).toEqual(["log.md"]);
      expect(await contents(device, "log.md")).toBe("one\ntwo\nthree\nfour\nfive\n");
    }
    expect((await remote.listAll()).records).toHaveLength(1);
  });

  test("a conflict keeps this device's version as a conflicted copy named by its current device name", async () => {
    const remote = new MemoryRemote();
    const a = newDevice(remote, "A");
    const b = newDevice(remote, "B");
    let name = "My phone";
    b.engine = createSyncEngine(
      { vault: b.vault, remote, index: b.index, codec: codec() },
      { deviceName: () => name, now: () => new Date(2026, 11, 3, 9, 5) },
    );
    await a.vault.write("plan.md", text("Draft.\n"));
    await a.engine.run("manual");
    await b.engine.run("manual");

    await a.vault.write("plan.md", text("Draft by A.\n"));
    await b.vault.write("plan.md", text("Draft by B.\n"));
    await a.engine.run("manual");
    name = "Work/phone";
    await b.engine.run("manual");

    const copy = "plan (Conflicted copy Work-phone 202612030905).md";
    expect(await paths(b)).toEqual([copy, "plan.md"]);
    expect(await contents(b, copy)).toBe("Draft by B.\n");
    expect(await contents(b, "plan.md")).toBe("Draft by A.\n");
  });

  test("pull never resurrects a note queued for deletion", async () => {
    const remote = new MemoryRemote();
    const a = newDevice(remote, "A");
    const b = newDevice(remote, "B");
    await a.vault.write("doomed.md", text("Delete me.\n"));
    await a.vault.write("other.md", text("Keep me.\n"));
    await a.engine.run("manual");
    await b.engine.run("manual");

    await a.vault.trashFile("doomed.md");
    await b.vault.write("other.md", text("Keep me, edited on B.\n"));
    await b.engine.run("manual");
    await a.engine.run("manual");
    await b.engine.run("manual");

    for (const device of [a, b]) {
      expect(await paths(device)).toEqual(["other.md"]);
      expect(await contents(device, "other.md")).toBe("Keep me, edited on B.\n");
    }
    expect(await livePaths(remote, codec())).toEqual(["other.md"]);
  });

  test("long notes and attachments go through blobs, uploaded once per version, and a file over the limit is reported", async () => {
    const remote = new CountingRemote({ blobLimit: 256 * KiB });
    const a = newDevice(remote, "A");
    const b = newDevice(remote, "B");
    const statuses: SyncStatus[] = [];
    a.engine.onStatus((status) => statuses.push(status));
    const photo = randomBytes(200 * KiB);
    const draft = longNote(4000);
    expect(draft.length).toBeGreaterThan(64 * KiB);
    await a.vault.write("assets/photo.png", photo);
    await a.vault.write("drafts/long.md", text(draft));
    await a.vault.write("videos/clip.mp4", randomBytes(300 * KiB));
    await a.vault.write("small.md", text("Small.\n"));

    await a.engine.run("manual");
    await b.engine.run("manual");
    await b.vault.write("drafts/long.md", text(`${draft}Appended on B.\n`));
    await b.engine.run("manual");
    await a.vault.write("small.md", text("Small, edited.\n"));
    await a.engine.run("manual");
    await b.engine.run("manual");

    expect(await paths(a)).toEqual([
      "assets/photo.png",
      "drafts/long.md",
      "small.md",
      "videos/clip.mp4",
    ]);
    expect(await paths(b)).toEqual(["assets/photo.png", "drafts/long.md", "small.md"]);
    for (const device of [a, b]) {
      expect(await device.vault.read("assets/photo.png")).toEqual(photo);
      expect(await contents(device, "drafts/long.md")).toBe(`${draft}Appended on B.\n`);
      expect(await contents(device, "small.md")).toBe("Small, edited.\n");
    }
    expect(remote.uploads).toBe(3);
    const { records } = await remote.listAll();
    expect(records.map((r) => r.payload.blobs.length).sort((x, y) => x - y)).toEqual([0, 1, 1]);
    for (const record of records) expect(record.payload.bytes.length).toBeLessThan(KiB);
    expect(
      statuses.filter((s) => s.state === "idle").map((s) => s.state === "idle" && s.tooLarge),
    ).toEqual([["videos/clip.mp4"], ["videos/clip.mp4"]]);
  });

  test("renaming a note on one device moves it on the other, keeping its record", async () => {
    const remote = new MemoryRemote();
    const a = newDevice(remote, "A");
    const b = newDevice(remote, "B");
    await a.vault.write("draft.md", text("Words.\n"));
    await a.engine.run("manual");
    await b.engine.run("manual");
    const before = await rkeys(remote);

    await a.vault.rename("draft.md", "notes/final.md");
    await a.engine.run("manual");
    await b.engine.run("manual");

    for (const device of [a, b]) {
      expect(await paths(device)).toEqual(["notes/final.md"]);
      expect(await contents(device, "notes/final.md")).toBe("Words.\n");
    }
    expect(await rkeys(remote)).toEqual(before);
  });

  test("a crash around the first put of a note creates no duplicate record", async () => {
    const remote = new CrashingRemote();
    const a = newDevice(remote, "A");
    const b = newDevice(remote, "B");

    for (const crash of ["before put", "after put"] as const) {
      await a.vault.write(`${crash}.md`, text(`Crashed ${crash}.\n`));
      remote.crash = crash;
      await expect(a.engine.run("manual")).rejects.toThrow();
      await a.engine.run("manual");
    }
    await b.engine.run("manual");

    for (const device of [a, b]) {
      expect(await paths(device)).toEqual(["after put.md", "before put.md"]);
      expect(await contents(device, "after put.md")).toBe("Crashed after put.\n");
    }
    expect(await rkeys(remote)).toHaveLength(2);
  });

  test("a device with lost local state binds an identical vault without writes", async () => {
    const remote = new MemoryRemote();
    const a = newDevice(remote, "A");
    const files = {
      "notes/one.md": text("One.\n"),
      "notes/two.md": text("Two.\n"),
      "photo.png": randomBytes(100 * KiB),
    };
    for (const [path, data] of Object.entries(files)) await a.vault.write(path, data);
    await a.engine.run("manual");
    const before = await remote.listAll();

    const b = newDevice(remote, "B");
    for (const [path, data] of Object.entries(files)) await b.vault.write(path, data);
    const changes: unknown[] = [];
    b.vault.watch((change) => changes.push(change));
    await b.engine.run("open");

    expect(changes).toEqual([]);
    expect(await paths(b)).toEqual(Object.keys(files));
    expect((await remote.listAll()).rev).toBe(before.rev);

    await a.vault.write("notes/one.md", text("One, edited on A.\n"));
    await a.engine.run("manual");
    await b.engine.run("manual");
    expect(await paths(b)).toEqual(Object.keys(files));
    expect(await contents(b, "notes/one.md")).toBe("One, edited on A.\n");
  });

  test("files outside the rules are neither deleted nor pulled, and catch up once the rules include them", async () => {
    const remote = new MemoryRemote();
    let excluded = false;
    let drafts = false;
    const a = newDevice(
      remote,
      "A",
      (path) => !(excluded && path === "private.md") && (drafts || !path.startsWith("drafts/")),
    );
    const b = newDevice(remote, "B");
    await a.vault.write("private.md", text("Written on A.\n"));
    await b.vault.write("drafts/idea.md", text("A draft.\n"));
    await a.engine.run("manual");
    await b.engine.run("manual");
    await a.engine.run("manual");
    expect(await paths(a)).toEqual(["private.md"]);

    excluded = true;
    await a.engine.run("manual");
    await b.vault.write("private.md", text("Written on A.\nEdited on B.\n"));
    await b.engine.run("manual");
    await a.engine.run("manual");
    expect(await contents(a, "private.md")).toBe("Written on A.\n");
    expect(await paths(b)).toEqual(["drafts/idea.md", "private.md"]);

    excluded = false;
    await a.engine.run("manual");
    expect(await contents(a, "private.md")).toBe("Written on A.\nEdited on B.\n");

    drafts = true;
    await a.engine.run("manual");
    expect(await paths(a)).toEqual(["private.md"]);
    await a.engine.run("rescan");
    expect(await paths(a)).toEqual(["drafts/idea.md", "private.md"]);
    expect(await rkeys(remote)).toHaveLength(2);
  });

  test("records that can't be read or point outside the vault are skipped and reported, and the rest syncs", async () => {
    const remote = new MemoryRemote();
    const a = newDevice(remote, "A");
    await a.vault.write("note.md", text("A note.\n"));
    await a.engine.run("manual");
    const [{ rkey: noteId }] = await a.index.entries();
    const forge = async (rkey: string, path: string) =>
      remote.put(
        rkey,
        await codec().encode(rkey, {
          path,
          kind: "markdown",
          parent: null,
          content: { inline: text("Forged.\n") },
        }),
      );
    await forge(noteId, ".Obsidian/snippets/note.md");
    await forge("plugin", ".obsidian/plugins/x/main.md");
    await forge("escape", "notes/../../outside.md");
    await remote.put("garbled", { bytes: text("not a record"), blobs: [] });

    const unreadable = (device: Device) => {
      let last: string[] | null = null;
      device.engine.onStatus((status) => {
        if (status.state === "idle") last = status.unreadable.map((u) => u.rkey).sort();
      });
      return () => last;
    };
    const b = newDevice(remote, "B");
    const seenByA = unreadable(a);
    const seenByB = unreadable(b);
    await b.vault.write("from b.md", text("Written on B.\n"));
    await b.engine.run("manual");
    await a.vault.write("note.md", text("A note, edited on A.\n"));
    await a.engine.run("manual");
    await a.engine.run("manual");

    expect(await paths(a)).toEqual(["from b.md", "note.md"]);
    expect(await contents(a, "note.md")).toBe("A note, edited on A.\n");
    expect(await paths(b)).toEqual(["from b.md"]);
    expect(seenByA()).toEqual(["escape", "garbled", noteId, "plugin"].sort());
    expect(seenByB()).toEqual(["escape", "garbled", noteId, "plugin"].sort());
    const forged = (await remote.listAll()).records.find((r) => r.rkey === noteId)!;
    expect(await codec().decode(noteId, forged.payload)).toMatchObject({
      path: ".Obsidian/snippets/note.md",
    });
  });
});

test("conflicted copies are recognised in the current and the old naming, so copies already in vaults stay listed", () => {
  for (const path of [
    "plan (Conflicted copy Mac 202612030905).md",
    "Notes/plan (Conflicted copy My phone 202612030905) 2.md",
    "scan (Conflicted copy iPad 202612030905)",
    "plan (conflict Mac 2026-12-03).md",
    "Notes/plan (conflict 1.1.x 2026-12-03) 3.md",
  ])
    expect(isConflictCopy(path)).toBe(true);
  for (const path of [
    "plan.md",
    "plan (Conflicted copy Mac 2026-12-03).md",
    "plan (conflict Mac 202612030905).md",
    "plan (Conflicted copy Mac 202612030905)/note.md",
  ])
    expect(isConflictCopy(path)).toBe(false);
});

describe("changing encryption", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const encrypting = () => new EncryptingCodec(key, "vault-1");
  const encryptingMode = () => new MixedCodec(encrypting(), [new PlainCodec()]);
  const plainMode = () => new MixedCodec(new PlainCodec(), [encrypting()]);
  const attachment = randomBytes(100 * KiB);

  const switchTo = (device: Device, remote: MemoryRemote, name: string, codec: Codec) => {
    void device.engine.dispose();
    device.engine = createSyncEngine(
      { vault: device.vault, remote, index: device.index, codec },
      { deviceName: () => name },
    );
  };

  const readAs = async (remote: MemoryRemote, codec: Codec) => {
    const files = new Map<string, Uint8Array>();
    for (const { rkey, payload } of (await remote.listAll()).records) {
      const state = await codec.decode(rkey, payload);
      if (isTombstone(state)) continue;
      const data =
        "inline" in state.content
          ? state.content.inline
          : await codec.openBlob(rkey, await remote.getBlob(state.content.blob));
      files.set(state.path, data);
    }
    return files;
  };

  const vaultFiles = async (device: Device) => {
    const files = new Map<string, Uint8Array>();
    for (const path of await paths(device)) files.set(path, await device.vault.read(path));
    return files;
  };

  test("each switch re-encodes every record and blob, and a device catches up once it follows", async () => {
    const remote = new MemoryRemote();
    const a = simulatedDevice(remote, "A");
    const b = simulatedDevice(remote, "B");
    await a.vault.write("note.md", text("Private.\n"));
    await a.vault.write("scan.pdf", attachment);
    await a.engine.run("manual");
    await b.engine.run("manual");
    await b.vault.write("note.md", text("Private.\nEdited on B while locked.\n"));

    switchTo(a, remote, "A", encryptingMode());
    await a.engine.run("rescan");
    expect(await readAs(remote, encrypting())).toEqual(await vaultFiles(a));
    switchTo(b, remote, "B", encryptingMode());
    await b.engine.run("rescan");
    await a.engine.run("interval");
    expect(await contents(a, "note.md")).toBe("Private.\nEdited on B while locked.\n");

    switchTo(a, remote, "A", plainMode());
    await a.engine.run("rescan");
    expect(await readAs(remote, new PlainCodec())).toEqual(await vaultFiles(a));
    await a.vault.write("from a.md", text("Written after the switch.\n"));
    await a.engine.run("change");
    await b.vault.write("from b.md", text("Written on B before it noticed.\n"));
    await b.engine.run("change");
    await a.engine.run("interval");
    switchTo(b, remote, "B", plainMode());
    await b.engine.run("rescan");
    await a.engine.run("interval");

    expect(await paths(a)).toEqual(["from a.md", "from b.md", "note.md", "scan.pdf"]);
    expect(await vaultFiles(b)).toEqual(await vaultFiles(a));
    expect(await readAs(remote, new PlainCodec())).toEqual(await vaultFiles(a));
  });
});
