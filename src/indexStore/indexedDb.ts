import { Database } from "../util/indexedDb";
import {
  type Content,
  type Cursor,
  type IndexEntry,
  type IndexStore,
  keptContents,
} from "./indexStore";

const FILES = "files";
const CONTENTS = "contents";
const META = "meta";
const CURSOR = "cursor";

export class IndexedDbIndexStore implements IndexStore {
  private readonly db: Database;

  constructor(name: string) {
    this.db = new Database(
      name,
      (db) => {
        for (const store of Array.from(db.objectStoreNames)) db.deleteObjectStore(store);
        db.createObjectStore(FILES, { keyPath: "rkey" });
        db.createObjectStore(CONTENTS);
        db.createObjectStore(META);
      },
      2,
    );
  }

  async entries(): Promise<IndexEntry[]> {
    return this.db.request(
      FILES,
      "readonly",
      (store) => store.getAll() as IDBRequest<IndexEntry[]>,
    );
  }

  async content(rkey: string, hash: string): Promise<Uint8Array | null> {
    const saved = await this.db.request(
      CONTENTS,
      "readonly",
      (store) => store.get(rkey) as IDBRequest<Content[] | undefined>,
    );
    return saved?.find((c) => c.hash === hash)?.data ?? null;
  }

  async put(entry: IndexEntry, contents: Content[] = []): Promise<void> {
    await this.db.transact([FILES, CONTENTS], "readwrite", (tx) => {
      tx.objectStore(FILES).put(entry);
      const store = tx.objectStore(CONTENTS);
      const saved = store.get(entry.rkey) as IDBRequest<Content[] | undefined>;
      saved.onsuccess = () => {
        const kept = keptContents(entry, [...(saved.result ?? []), ...contents]);
        if (kept.length > 0) store.put(kept, entry.rkey);
        else if (saved.result) store.delete(entry.rkey);
      };
    });
  }

  async delete(rkey: string): Promise<void> {
    await this.db.transact([FILES, CONTENTS], "readwrite", (tx) => {
      tx.objectStore(FILES).delete(rkey);
      tx.objectStore(CONTENTS).delete(rkey);
    });
  }

  async cursor(): Promise<Cursor | null> {
    const saved = await this.db.request(
      META,
      "readonly",
      (store) => store.get(CURSOR) as IDBRequest<unknown>,
    );
    return typeof saved === "object" && saved !== null ? (saved as Cursor) : null;
  }

  async setCursor(cursor: Cursor): Promise<void> {
    await this.db.request(META, "readwrite", (store) => store.put(cursor, CURSOR));
  }

  close(): void {
    this.db.close();
  }
}

export function vaultIndexName(vaultId: string, installId: string): string {
  return `pds-sync-${vaultId}-${installId}`;
}
