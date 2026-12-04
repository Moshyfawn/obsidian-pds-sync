import type { BlobRef } from "../atproto/client";
import { blobCid } from "../util/cid";
import type { Blobs, Documents, ListedDocument, PublishedEntry, PublishIndex } from "./publisher";

export class MemoryPublishIndex implements PublishIndex {
  private readonly byRkey = new Map<string, PublishedEntry>();

  async entries(): Promise<PublishedEntry[]> {
    return [...this.byRkey.values()].map((e) => ({ ...e }));
  }

  async put(entry: PublishedEntry): Promise<void> {
    this.byRkey.set(entry.rkey, { ...entry });
  }

  async delete(rkey: string): Promise<void> {
    this.byRkey.delete(rkey);
  }
}

export class MemoryDocuments implements Documents {
  readonly records = new Map<string, Record<string, unknown>>();

  async put(rkey: string, record: Record<string, unknown>): Promise<void> {
    this.records.set(rkey, structuredClone(record));
  }

  async delete(rkey: string): Promise<void> {
    this.records.delete(rkey);
  }

  async list(): Promise<ListedDocument[]> {
    return [...this.records].map(([rkey, r]) => ({
      rkey,
      site: String(r.site),
      path: typeof r.path === "string" ? r.path : null,
      publishedAt: typeof r.publishedAt === "string" ? r.publishedAt : null,
    }));
  }
}

export class MemoryBlobs implements Blobs {
  static readonly URL = "https://pds.example/xrpc/com.atproto.sync.getBlob";
  readonly uploads = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  private readonly max: number;

  constructor(opts: { limit?: number } = {}) {
    this.max = opts.limit ?? 5 * 1024 * 1024;
  }

  async limit(): Promise<number> {
    return this.max;
  }

  async upload(bytes: Uint8Array, mimeType: string): Promise<BlobRef> {
    if (bytes.length > this.max) throw new Error("Blob too large");
    const cid = await blobCid(bytes);
    this.uploads.set(cid, { bytes: new Uint8Array(bytes), mimeType });
    return { $type: "blob", ref: { $link: cid }, mimeType, size: bytes.length };
  }

  url(ref: BlobRef): string {
    return `${MemoryBlobs.URL}?did=did:plc:alice&cid=${ref.ref.$link}`;
  }
}
