import type { BlobRef, Payload, Remote, RemoteChanges, RemoteListing, RemoteOp } from "./remote";

const revOf = (n: number) => n.toString().padStart(13, "0");

const copy = (payload: Payload): Payload => ({
  bytes: payload.bytes.slice(),
  blobs: payload.blobs.map((b) => ({ ...b })),
});

export class MemoryRemote implements Remote {
  private readonly records = new Map<string, Payload>();
  private readonly log: RemoteOp[] = [];
  private logStart = 0;
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly maxBlobSize: number;

  constructor({ blobLimit = Number.POSITIVE_INFINITY }: { blobLimit?: number } = {}) {
    this.maxBlobSize = blobLimit;
  }

  async put(rkey: string, payload: Payload): Promise<void> {
    this.records.set(rkey, copy(payload));
    this.log.push({ type: "put", rkey, payload: copy(payload) });
  }

  async delete(rkey: string): Promise<void> {
    if (!this.records.delete(rkey)) return;
    this.log.push({ type: "delete", rkey });
  }

  async changesSince(rev: string): Promise<RemoteChanges> {
    if (Number(rev) < this.logStart) return { truncated: true };
    const latest = new Map<string, RemoteOp>();
    for (const op of this.log.slice(Number(rev))) {
      latest.delete(op.rkey);
      latest.set(op.rkey, op.type === "put" ? { ...op, payload: copy(op.payload) } : op);
    }
    return { truncated: false, rev: revOf(this.log.length), ops: [...latest.values()] };
  }

  async listAll(): Promise<RemoteListing> {
    return {
      rev: revOf(this.log.length),
      records: [...this.records].map(([rkey, payload]) => ({ rkey, payload: copy(payload) })),
    };
  }

  resetLog(): void {
    this.logStart = this.log.length;
  }

  async blobLimit(): Promise<number> {
    return this.maxBlobSize;
  }

  async putBlob(data: Uint8Array): Promise<BlobRef> {
    if (data.length > this.maxBlobSize)
      throw new Error(`Blob over the ${this.maxBlobSize}-byte limit`);
    const cid = `blob${this.blobs.size}`;
    this.blobs.set(cid, data.slice());
    return { cid, size: data.length };
  }

  async getBlob(ref: BlobRef): Promise<Uint8Array> {
    const data = this.blobs.get(ref.cid);
    if (!data) throw new Error(`No such blob: ${ref.cid}`);
    return data.slice();
  }
}
