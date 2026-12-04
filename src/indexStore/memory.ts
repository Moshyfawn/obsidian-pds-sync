import {
  type Content,
  type Cursor,
  type IndexEntry,
  type IndexStore,
  keptContents,
} from "./indexStore";

export class MemoryIndexStore implements IndexStore {
  private readonly byRkey = new Map<string, IndexEntry>();
  private readonly contents = new Map<string, Content[]>();
  private saved: Cursor | null = null;

  async entries(): Promise<IndexEntry[]> {
    return [...this.byRkey.values()].map((entry) => structuredClone(entry));
  }

  async content(rkey: string, hash: string): Promise<Uint8Array | null> {
    return (
      this.contents
        .get(rkey)
        ?.find((c) => c.hash === hash)
        ?.data.slice() ?? null
    );
  }

  async put(entry: IndexEntry, contents: Content[] = []): Promise<void> {
    this.byRkey.set(entry.rkey, structuredClone(entry));
    const fresh = contents.map(({ hash, data }) => ({ hash, data: data.slice() }));
    const kept = keptContents(entry, [...(this.contents.get(entry.rkey) ?? []), ...fresh]);
    if (kept.length > 0) this.contents.set(entry.rkey, kept);
    else this.contents.delete(entry.rkey);
  }

  async delete(rkey: string): Promise<void> {
    this.byRkey.delete(rkey);
    this.contents.delete(rkey);
  }

  async cursor(): Promise<Cursor | null> {
    return this.saved && { ...this.saved };
  }

  async setCursor(cursor: Cursor): Promise<void> {
    this.saved = { ...cursor };
  }
}
