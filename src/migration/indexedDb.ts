import { Database } from "../util/indexedDb";
import type { MappedNote, MigrationState, MigrationStore } from "./store";

const STATE = "state";
const NOTES = "notes";
const SELF = "self";

export class IndexedDbMigrationStore implements MigrationStore {
  private readonly db: Database;

  constructor(name: string) {
    this.db = new Database(name, (db) => {
      db.createObjectStore(STATE);
      db.createObjectStore(NOTES, { keyPath: ["target", "rkey"] });
    });
  }

  async state(): Promise<MigrationState | null> {
    const saved = await this.db.request(
      STATE,
      "readonly",
      (store) => store.get(SELF) as IDBRequest<unknown>,
    );
    return typeof saved === "object" && saved !== null ? (saved as MigrationState) : null;
  }

  async setState(state: MigrationState): Promise<void> {
    await this.db.request(STATE, "readwrite", (store) => store.put(state, SELF));
  }

  async mapped(): Promise<MappedNote[]> {
    return this.db.request(
      NOTES,
      "readonly",
      (store) => store.getAll() as IDBRequest<MappedNote[]>,
    );
  }

  async map(note: MappedNote): Promise<void> {
    await this.db.request(NOTES, "readwrite", (store) => store.put(note));
  }

  close(): void {
    this.db.close();
  }
}
