import "fake-indexeddb/auto";
import { describe, expect, test } from "bun:test";
import { IndexedDbIndexStore } from "./indexedDb";
import type { IndexEntry, IndexStore } from "./indexStore";
import { MemoryIndexStore } from "./memory";

const text = (s: string) => new TextEncoder().encode(s);

const subjects: [string, () => () => IndexStore][] = [
  [
    "memory",
    () => {
      const store = new MemoryIndexStore();
      return () => store;
    },
  ],
  [
    "IndexedDB",
    () => {
      const name = `contract-${crypto.randomUUID()}`;
      let store: IndexedDbIndexStore | null = null;
      return () => {
        store?.close();
        store = new IndexedDbIndexStore(name);
        return store;
      };
    },
  ],
];

describe.each(subjects)("index store port contract (%s)", (_name, subject) => {
  test("entries, kept contents and the cursor survive a restart, and contents last only while a base or prior names them", async () => {
    const open = subject();
    let index = open();
    expect(await index.entries()).toEqual([]);
    expect(await index.cursor()).toBeNull();

    const base = { path: "note.md", hash: "h1", record: "r1" };
    const entry: IndexEntry = {
      rkey: "n1",
      path: "renamed.md",
      base,
      prior: { path: "note.md", hash: "h0" },
    };
    await index.put(entry, [
      { hash: "h1", data: text("one") },
      { hash: "h0", data: text("zero") },
      { hash: "stray", data: text("never named") },
    ]);
    await index.put({ rkey: "n2", path: null, base: null, deleted: true });
    await index.setCursor({
      rev: "0000000000007",
      listedAt: 1_700_000_000_000,
      unreadable: ["bad"],
    });

    index = open();
    const entries = await index.entries();
    expect(entries.sort((a, b) => a.rkey.localeCompare(b.rkey))).toEqual([
      entry,
      { rkey: "n2", path: null, base: null, deleted: true },
    ]);
    (entries[0].base as { path: string }).path = "mutated.md";
    expect((await index.entries()).find((e) => e.rkey === "n1")?.base?.path).toBe("note.md");
    expect(await index.cursor()).toEqual({
      rev: "0000000000007",
      listedAt: 1_700_000_000_000,
      unreadable: ["bad"],
    });
    expect(await index.content("n1", "h1")).toEqual(text("one"));
    expect(await index.content("n1", "h0")).toEqual(text("zero"));
    expect(await index.content("n1", "stray")).toBeNull();

    await index.put({ rkey: "n1", path: "moved.md", base });
    expect(await index.content("n1", "h1")).toEqual(text("one"));
    expect(await index.content("n1", "h0")).toBeNull();

    await index.put({ rkey: "n1", path: "moved.md", base: { path: "moved.md", hash: "h2" } }, [
      { hash: "h2", data: text("two") },
    ]);
    expect(await index.content("n1", "h1")).toBeNull();
    expect(await index.content("n1", "h2")).toEqual(text("two"));

    await index.delete("n1");
    index = open();
    expect((await index.entries()).map((e) => e.rkey)).toEqual(["n2"]);
    expect(await index.content("n1", "h2")).toBeNull();
  });
});
