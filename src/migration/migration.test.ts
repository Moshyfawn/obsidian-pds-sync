import { describe, expect, test } from "bun:test";
import { isTombstone } from "../codec/codec";
import { EncryptingCodec } from "../codec/encrypting";
import { createSyncEngine } from "../engine/engine";
import { simulatedDevice } from "../engine/simulation";
import { MemoryIndexStore } from "../indexStore/memory";
import { MarkpubRenderer } from "../publisher/markpub";
import { MemoryBlobs, MemoryDocuments, MemoryPublishIndex } from "../publisher/memory";
import { createPublisher, type PublishedEntry } from "../publisher/publisher";
import { MemoryRemote } from "../remote/memory";
import type { Payload } from "../remote/remote";
import { MemoryVault } from "../vault/memory";
import type { Vault } from "../vault/vault";
import { bridge, finishMigration } from "./bridge";
import type { LegacyDocument, LegacyListing, LegacyNote, LegacySource } from "./legacyReader";
import { migrate } from "./migrate";
import { type MappedNote, MemoryMigrationStore, type MigrationState, type Scope } from "./store";

const yaml = {
  parse: (text: string) => Bun.YAML.parse(text),
  stringify: (value: unknown) => Bun.YAML.stringify(value, null, 2),
};
const text = (s: string) => new TextEncoder().encode(s);
const plain = (b: Uint8Array) => new TextDecoder().decode(b);

const DID = "did:plc:alice";
const PUBLICATION = {
  uri: `at://${DID}/site.standard.publication/3lpub`,
  url: "https://alice.example",
};
const POST_RKEY = "3lpost";
const PUBLISHED_AT = "2025-04-01T09:00:00.000Z";
const TODAY = new Date(2026, 11, 3, 12);
const vaultKey = crypto.getRandomValues(new Uint8Array(32));
const codec = () => new EncryptingCodec(vaultKey, "vault-1");

class Crash {
  in: number | null = null;

  tick() {
    if (this.in === null) return;
    if (--this.in > 0) return;
    this.in = null;
    throw new Error("the app was killed");
  }
}

class KilledVault extends MemoryVault {
  constructor(private readonly crash: Crash) {
    super();
  }

  override async write(path: string, data: Uint8Array) {
    this.crash.tick();
    await super.write(path, data);
  }
}

class KilledRemote extends MemoryRemote {
  constructor(private readonly crash: Crash) {
    super();
  }

  override async put(rkey: string, payload: Payload) {
    this.crash.tick();
    await super.put(rkey, payload);
    this.crash.tick();
  }
}

class KilledStore extends MemoryMigrationStore {
  constructor(private readonly crash: Crash) {
    super();
  }

  override async setState(state: MigrationState) {
    this.crash.tick();
    await super.setState(state);
  }

  override async map(note: MappedNote) {
    this.crash.tick();
    await super.map(note);
  }
}

class KilledPublishIndex extends MemoryPublishIndex {
  constructor(private readonly crash: Crash) {
    super();
  }

  override async put(entry: PublishedEntry) {
    this.crash.tick();
    await super.put(entry);
  }
}

const SYNCED_BY_FLAG = (path: string, data: Uint8Array) =>
  path.endsWith(".md") && /^atproto_sync: true$/m.test(plain(data));
const covers = (scope: Scope) => (scope === "flagged" ? SYNCED_BY_FLAG : () => true);

function inSpace(files: MemoryVault, scope: Scope): Vault {
  const rules = covers(scope);
  return {
    list: async () => {
      const listed = [];
      for (const file of await files.list())
        if (rules(file.path, await files.read(file.path))) listed.push(file);
      return listed;
    },
    covers: rules,
    allows: (path) => files.allows(path),
    exists: (path) => files.exists(path),
    read: (path) => files.read(path),
    write: (path, data) => files.write(path, data),
    trashFile: (path) => files.trashFile(path),
    rename: (from, to) => files.rename(from, to),
    watch: (listener) => files.watch(listener),
  };
}

const record = (
  rkey: string,
  cid: string,
  path: string,
  markdown: string,
  frontmatter?: Record<string, unknown>,
): LegacyNote => ({
  rkey,
  cid,
  uri: `at://${DID}/xyz.2877686.obsidian-pds-sync.note/${rkey}`,
  path,
  title: path.replace(/^.*\//, "").replace(/\.md$/, ""),
  markdown,
  publishedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-11-30T12:00:00.000Z",
  frontmatter: frontmatter ?? { pds: true },
});

class LegacyPds implements LegacySource {
  records = new Map<string, LegacyNote>();
  posts = new Map<string, LegacyDocument>([
    [
      POST_RKEY,
      {
        rkey: POST_RKEY,
        cid: "c-post",
        path: null,
        publishedAt: PUBLISHED_AT,
        title: "Hello",
        markdown: "Public text %%private aside%%.\n",
        updatedAt: null,
      },
    ],
  ]);
  unreadable = new Set<string>();
  beforeDelete: (note: LegacyNote) => Promise<void> = async () => {};

  constructor(private readonly crash: Crash) {}

  write(note: LegacyNote) {
    this.records.set(note.rkey, structuredClone(note));
  }

  async notes(): Promise<LegacyListing> {
    return {
      rkeys: new Set([...this.records.keys(), ...this.unreadable]),
      notes: structuredClone([...this.records.values()]),
    };
  }

  async documents(uri: string): Promise<LegacyDocument[]> {
    return uri === PUBLICATION.uri ? structuredClone([...this.posts.values()]) : [];
  }

  async delete(rkey: string, cid: string): Promise<boolean> {
    const note = this.records.get(rkey);
    if (!note) return true;
    if (note.cid !== cid) return false;
    await this.beforeDelete(note);
    this.records.delete(rkey);
    this.crash.tick();
    return true;
  }
}

const index = (target: string, rkey: string, cid: string, hash: string) =>
  `pds_target: ${target}\npds_rkey: ${rkey}\npds_cid: ${cid}\npds_uri: at://${DID}/${target === "standard-site" ? "site.standard.document" : "xyz.2877686.obsidian-pds-sync.note"}/${rkey}\npds_hash: ${hash}\npds_synced_at: 2026-11-30T10:00:00.000Z\n`;
const KEPT = `---\npds: true\ntags:\n  - a\n${index("e2ee-pds", "3lkept", "c-kept", "6db8f9fd822b54e1")}---\nUnchanged everywhere.\n`;
const PHONE = `---\npds: true\n${index("e2ee-pds", "3lphone", "c-phone-1", "916bb20b6377a441")}---\nWritten here.\n`;
const BOTH = `---\npds: true\n${index("e2ee-pds", "3lboth", "c-both-1", "90244339ccb21372")}---\nEdited on this device.\n`;
const POST = `---\npds_publish: true\ntitle: Hello\n${index("standard-site", POST_RKEY, "c-post", "6cbb4602ee8ebfd4")}---\nPublic text %%private aside%%.\n`;

async function legacyDevice(crash: Crash) {
  const files = new KilledVault(crash);
  const seed = async (path: string, content: string | Uint8Array) =>
    MemoryVault.prototype.write.call(
      files,
      path,
      typeof content === "string" ? text(content) : content,
    );
  await seed("Notes/kept.md", KEPT);
  await seed("Notes/phone.md", PHONE);
  await seed("Notes/both.md", BOTH);
  await seed("Blog/post.md", POST);
  await seed("Drafts/never synced.md", "Not flagged, never synced.\n");
  await seed("image.png", new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
  const legacy = new LegacyPds(crash);
  legacy.write(
    record("3lkept", "c-kept", "Notes/kept.md", "Unchanged everywhere.\n", {
      pds: true,
      tags: ["a"],
    }),
  );
  legacy.write(record("3lphone", "c-phone-2", "Notes/phone.md", "Edited on the phone.\n"));
  legacy.write(record("3lboth", "c-both-2", "Notes/both.md", "Edited on the phone too.\n"));
  legacy.write(
    record("3lgone", "c-gone", "Notes/gone.md", "Deleted here, but not on the record.\n"),
  );
  legacy.unreadable.add("3lunreadable");
  return { files, legacy };
}

const OPTIONS = {
  syncFolder: "",
  legacyPublishFlag: false,
  publication: PUBLICATION,
  deviceName: "Desktop",
};

async function upgrade(scope: Scope, crashAt: number | null) {
  const crash = new Crash();
  const { files, legacy } = await legacyDevice(crash);
  const remote = new KilledRemote(crash);
  const store = new KilledStore(crash);
  const published = new KilledPublishIndex(crash);
  const indexStore = new MemoryIndexStore();
  await store.setState({
    phase: "spaceCreated",
    did: DID,
    space: `at:space/${DID}/vault/vault-1`,
    scope,
  });
  const ports = {
    files,
    space: { vault: inSpace(files, scope), remote, index: indexStore, codec: codec() },
    legacy,
    store,
    published,
    yaml,
  };
  const run = () => migrate(ports, { ...OPTIONS, now: () => TODAY });
  crash.in = crashAt;
  let killed = false;
  try {
    await run();
  } catch {
    killed = true;
    await run();
  }
  return { killed, files, remote, published, store, legacy, crash, ports };
}

async function contents(vault: MemoryVault) {
  const out: Record<string, string> = {};
  for (const { path } of await vault.list()) out[path] = plain(await vault.read(path));
  return out;
}

const FLAGGED_NOTES = [
  "Blog/post.md",
  "Notes/both (Conflicted copy Desktop 202612031200).md",
  "Notes/both.md",
  "Notes/gone.md",
  "Notes/kept.md",
  "Notes/phone.md",
];

describe.each<[Scope, string[]]>([
  ["flagged", FLAGGED_NOTES],
  ["vault", [...FLAGGED_NOTES, "Drafts/never synced.md", "image.png"].sort()],
])("upgrading with the %s scope", (scope, expected) => {
  test("every note lands in the space once, even when the app is killed at any step", async () => {
    for (let crashAt = 1; ; crashAt++) {
      const { killed, files, remote, published } = await upgrade(scope, crashAt);

      const laptop = simulatedDevice(remote, "Laptop", codec(), covers(scope));
      await laptop.engine.run("open");
      const space = await contents(laptop.vault);
      expect(Object.keys(space).sort()).toEqual(expected);
      expect((await remote.listAll()).records).toHaveLength(expected.length);

      expect(space["Notes/kept.md"]).toContain("Unchanged everywhere.");
      expect(space["Notes/phone.md"]).toContain("Edited on the phone.");
      expect(space["Notes/both.md"]).toContain("Edited on this device.");
      expect(space["Notes/both (Conflicted copy Desktop 202612031200).md"]).toContain(
        "Edited on the phone too.",
      );
      expect(space["Notes/gone.md"]).toContain("Deleted here, but not on the record.");
      for (const [path, note] of Object.entries(space)) {
        if (!path.endsWith(".md")) continue;
        expect(note).not.toMatch(/^(pds|pds_publish|pds_[a-z_]+):/m);
        if (scope === "flagged") expect(note).toMatch(/^atproto_sync: true$/m);
        else expect(note).not.toContain("atproto_sync");
      }
      expect(space["Blog/post.md"]).toMatch(/^atproto_publish: true$/m);

      const local = await contents(files);
      expect(local["Drafts/never synced.md"]).toBe("Not flagged, never synced.\n");
      for (const path of expected) expect(local[path]).toBe(space[path]);

      expect(await published.entries()).toEqual([
        { rkey: POST_RKEY, path: "Blog/post.md", publishedAt: PUBLISHED_AT, url: null, hash: null },
      ]);
      if (!killed) break;
    }
  });
});

test("published posts keep their rkeys and dates and stop leaking comments", async () => {
  const { files, published } = await upgrade("flagged", null);
  const documents = new MemoryDocuments();
  const publisher = createPublisher(
    {
      vault: inSpace(files, "flagged"),
      files,
      documents,
      index: published,
      renderer: new MarkpubRenderer(),
      blobs: new MemoryBlobs(),
    },
    { publication: PUBLICATION, parseYaml: yaml.parse },
  );
  await publisher.reconcile();
  expect([...documents.records.keys()]).toEqual([POST_RKEY]);
  const post = documents.records.get(POST_RKEY)!;
  expect(post.publishedAt).toBe(PUBLISHED_AT);
  expect(JSON.stringify(post)).not.toContain("private aside");
});

const day = (n: number) => new Date(TODAY.getTime() + n * 86_400_000);

async function spaceTexts(remote: MemoryRemote): Promise<string[]> {
  const texts: string[] = [];
  for (const { rkey, payload } of (await remote.listAll()).records) {
    const state = await codec().decode(rkey, payload);
    if (!isTombstone(state) && "inline" in state.content) texts.push(plain(state.content.inline));
  }
  return texts;
}

test("late 1.1.x edits reach the space, and legacy records are deleted only once verified", async () => {
  for (let crashAt = 1; ; crashAt++) {
    const { files, remote, legacy, crash, store, ports } = await upgrade("flagged", null);
    const engine = createSyncEngine(ports.space, { deviceName: () => "Desktop", now: () => TODAY });
    const sync = () => engine.run("manual");
    const options = (n: number) => ({ ...OPTIONS, now: () => day(n) });
    let killed = false;
    const survive = async <T>(step: () => Promise<T>): Promise<T> => {
      try {
        return await step();
      } catch (err) {
        if (!(err instanceof Error) || err.message !== "the app was killed") throw err;
        killed = true;
        return step();
      }
    };
    const pluginRun = (n: number) =>
      survive(async () => {
        await sync();
        return bridge(ports, options(n));
      });

    await files.rename("Notes/kept.md", "Archive/kept.md");
    const desktop = plain(await files.read("Notes/phone.md"));
    await files.write(
      "Notes/phone.md",
      text(desktop.replace("Edited on the phone.", "Edited on Desktop in 2.0.")),
    );
    await sync();
    await bridge(ports, options(0));

    const later = { updatedAt: new Date(2026, 11, 4, 12).toISOString() };
    const phone = (rkey: string, cid: string, path: string, markdown: string) =>
      legacy.write({ ...record(rkey, cid, path, markdown), ...later });
    legacy.write({
      ...record("3lkept", "c-kept-2", "Notes/kept.md", "Edited on the phone after the upgrade.\n", {
        pds: true,
        tags: ["a"],
      }),
      ...later,
    });
    phone("3lphone", "c-phone-3", "Notes/phone.md", "Phone again.\n");
    phone("3lnew", "c-new", "Notes/new on phone.md", "Written on 1.1.x during the bridge.\n");
    legacy.posts.set(POST_RKEY, {
      ...legacy.posts.get(POST_RKEY)!,
      cid: "c-post-2",
      markdown: "Public text, edited on the phone.\n",
      ...later,
    });

    crash.in = crashAt;
    expect((await pluginRun(1)).quiet).toBe(false);
    expect((await pluginRun(10)).quiet).toBe(false);
    expect((await pluginRun(15)).quiet).toBe(true);

    const laptop = simulatedDevice(remote, "Laptop", codec());
    await laptop.engine.run("open");
    const space = await contents(laptop.vault);
    expect(space["Archive/kept.md"]).toContain("Edited on the phone after the upgrade.");
    expect(space["Archive/kept.md"]).toMatch(/^atproto_sync: true$/m);
    expect(space["Notes/kept.md"]).toBeUndefined();
    expect(space["Notes/phone.md"]).toContain("Edited on Desktop in 2.0.");
    expect(space["Notes/phone (Conflicted copy 1.1 202612041200).md"]).toContain("Phone again.");
    expect(space["Notes/new on phone.md"]).toContain("Written on 1.1.x during the bridge.");
    expect(space["Notes/new on phone.md"]).not.toMatch(/^pds/m);
    expect(space["Blog/post (Conflicted copy 1.1 202612041200).md"]).toContain(
      "Public text, edited on the phone.",
    );
    expect(space["Blog/post (Conflicted copy 1.1 202612041200).md"]).not.toContain(
      "atproto_publish",
    );
    expect(space["Blog/post.md"]).toContain("Public text %%private aside%%.");

    await files.trashFile("Notes/new on phone.md");
    await files.trashFile("Notes/both (Conflicted copy Desktop 202612031200).md");
    phone("3lgone", "c-gone-2", "Notes/gone.md", "Restored, then edited on the phone.\n");
    let late = true;
    legacy.beforeDelete = async (note) => {
      expect((await spaceTexts(remote)).some((t) => t.includes(note.markdown))).toBe(true);
      if (late)
        phone("3lphone", "c-phone-4", "Notes/phone.md", "Phone, after the final catch-up.\n");
      late = false;
    };
    const first = await survive(() => finishMigration({ ...ports, sync }, options(16)));
    if (!killed) {
      expect(first).toEqual({ deleted: 2, changed: 1, unverified: 2, unreadable: 1 });
      expect([...legacy.records.keys()].sort()).toEqual(["3lboth", "3lnew", "3lphone"]);
      expect((await store.state())?.phase).toBe("verified");
    }

    const lateCopy = "Notes/phone (Conflicted copy 1.1 202612041200) 2.md";
    const syncWithoutLateCopy = async () => {
      if (await files.exists(lateCopy)) await files.trashFile(lateCopy);
      await sync();
    };
    const second = await survive(() =>
      finishMigration({ ...ports, sync: syncWithoutLateCopy }, options(17)),
    );
    if (!killed) {
      expect(second).toEqual({ deleted: 0, changed: 0, unverified: 3, unreadable: 1 });
      expect([...legacy.records.keys()].sort()).toEqual(["3lboth", "3lnew", "3lphone"]);
    }
    for (const rkey of ["3lboth", "3lnew"]) expect([...legacy.records.keys()]).toContain(rkey);
    expect((await store.state())?.phase).toBe("deleted");
    await laptop.engine.run("manual");
    const final = await contents(laptop.vault);
    expect(final["Notes/gone.md"]).toContain("Restored, then edited on the phone.");
    if (!killed) expect(final[lateCopy]).toBeUndefined();
    expect(final["Notes/new on phone.md"]).toBeUndefined();
    expect(await bridge(ports, options(18))).toEqual({ imported: 0, quiet: false });
    if (!killed) break;
  }
});
