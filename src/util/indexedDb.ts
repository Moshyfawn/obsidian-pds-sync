export class Database {
  private db: Promise<IDBDatabase> | null = null;

  constructor(
    private readonly name: string,
    private readonly upgrade: (db: IDBDatabase) => void,
    private readonly version = 1,
  ) {}

  async request<T>(
    store: string,
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    let req: IDBRequest<T> | undefined;
    await this.transact([store], mode, (tx) => {
      req = run(tx.objectStore(store));
    });
    return (req as IDBRequest<T>).result;
  }

  async transact(
    stores: string[],
    mode: IDBTransactionMode,
    run: (tx: IDBTransaction) => void,
  ): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      tx.addEventListener("complete", () => resolve());
      tx.addEventListener("error", () =>
        reject(tx.error ?? new Error("IndexedDB transaction failed")),
      );
      tx.addEventListener("abort", () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted")),
      );
      run(tx);
    });
  }

  close(): void {
    void this.db?.then((db) => db.close()).catch(() => {});
    this.db = null;
  }

  private open(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    this.db = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(this.name, this.version);
      req.addEventListener("upgradeneeded", () => this.upgrade(req.result));
      req.addEventListener("success", () => resolve(req.result));
      req.addEventListener("error", () =>
        reject(req.error ?? new Error("Couldn't open IndexedDB")),
      );
    });
    this.db.catch(() => {
      this.db = null;
    });
    return this.db;
  }
}
