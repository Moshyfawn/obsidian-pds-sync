import type { AtpClient, BlobRef, ListedRecord } from "../atproto/client";
import { DOCUMENT_COLLECTION, PUBLICATION_COLLECTION } from "../settings";
import type { Blobs, Documents, ListedDocument, Publication } from "./publisher";

const FALLBACK_BLOB_LIMIT = 5 * 1024 * 1024;

export class AtprotoDocuments implements Documents {
  constructor(private readonly client: AtpClient) {}

  async put(rkey: string, record: Record<string, unknown>): Promise<void> {
    await this.client.putRecord({ collection: DOCUMENT_COLLECTION, rkey, record });
  }

  async delete(rkey: string): Promise<void> {
    await this.client.deleteRecord({ collection: DOCUMENT_COLLECTION, rkey });
  }

  async list(): Promise<ListedDocument[]> {
    return (await listAll(this.client, DOCUMENT_COLLECTION)).map(({ rkey, value }) => ({
      rkey,
      site: typeof value.site === "string" ? value.site : "",
      path: typeof value.path === "string" ? value.path : null,
      publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : null,
    }));
  }
}

export class AtprotoBlobs implements Blobs {
  private max: Promise<number> | null = null;

  constructor(private readonly client: AtpClient) {}

  limit(): Promise<number> {
    if (!this.max) {
      this.max = this.client.describeServer().then((d) => d.blobUploadLimit ?? FALLBACK_BLOB_LIMIT);
      this.max.catch(() => {
        this.max = null;
      });
    }
    return this.max;
  }

  upload(bytes: Uint8Array, mimeType: string): Promise<BlobRef> {
    return this.client.uploadBlob(bytes, mimeType);
  }

  url(ref: BlobRef): string {
    const pds = (this.client.pdsUrl ?? "").replace(/\/+$/, "");
    const did = encodeURIComponent(this.client.did ?? "");
    return `${pds}/xrpc/com.atproto.sync.getBlob?did=${did}&cid=${ref.ref.$link}`;
  }
}

export interface PublicationOption extends Publication {
  name: string;
  leaflet: boolean;
}

const LEAFLET_PREFERENCES = [
  "showComments",
  "showMentions",
  "showPrevNext",
  "showFirstLast",
  "prevNextDirection",
  "showRecommends",
  "showOtherPublicationsInTags",
];

export function isLeafletPublication(record: Record<string, unknown>): boolean {
  const theme = record.theme as { $type?: unknown } | undefined;
  if (typeof theme?.$type === "string" && theme.$type.startsWith("pub.leaflet.")) return true;
  const preferences = record.preferences;
  if (
    preferences &&
    typeof preferences === "object" &&
    LEAFLET_PREFERENCES.some((key) => key in preferences)
  )
    return true;
  try {
    const host = new URL(String(record.url)).hostname;
    return host === "leaflet.pub" || host.endsWith(".leaflet.pub");
  } catch {
    return false;
  }
}

export async function listPublications(client: AtpClient): Promise<PublicationOption[]> {
  return (await listAll(client, PUBLICATION_COLLECTION)).flatMap(({ uri, value }) =>
    typeof value.url === "string"
      ? [
          {
            uri,
            url: value.url,
            name: typeof value.name === "string" && value.name ? value.name : value.url,
            leaflet: isLeafletPublication(value),
          },
        ]
      : [],
  );
}

export async function listAll(client: AtpClient, collection: string): Promise<ListedRecord[]> {
  const records: ListedRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listRecords({ collection, limit: 100, cursor });
    records.push(...page.records);
    cursor = page.cursor;
  } while (cursor);
  return records;
}
