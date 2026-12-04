import { Database } from "../util/indexedDb";
import type { PublishedEntry, PublishIndex } from "./publisher";

const DOCUMENTS = "documents";

export class IndexedDbPublishIndex implements PublishIndex {
  private readonly db: Database;

  constructor(name: string) {
    this.db = new Database(name, (db) => db.createObjectStore(DOCUMENTS, { keyPath: "rkey" }));
  }

  async entries(): Promise<PublishedEntry[]> {
    return this.db.request(
      DOCUMENTS,
      "readonly",
      (store) => store.getAll() as IDBRequest<PublishedEntry[]>,
    );
  }

  async put(entry: PublishedEntry): Promise<void> {
    await this.db.request(DOCUMENTS, "readwrite", (store) => store.put(entry));
  }

  async delete(rkey: string): Promise<void> {
    await this.db.request(DOCUMENTS, "readwrite", (store) => store.delete(rkey));
  }

  close(): void {
    this.db.close();
  }
}
