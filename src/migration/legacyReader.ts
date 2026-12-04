import { type AtpClient, XrpcError } from "../atproto/client";
import { listAll } from "../publisher/atproto";
import { DOCUMENT_COLLECTION, LEGACY_NOTE_COLLECTION } from "../settings";
import { decryptJson } from "./e2ee";

export interface LegacyNote {
  rkey: string;
  cid: string;
  uri: string;
  path: string;
  title: string;
  markdown: string;
  publishedAt?: string;
  updatedAt?: string;
  frontmatter?: Record<string, unknown>;
}

export interface LegacyListing {
  rkeys: Set<string>;
  notes: LegacyNote[];
}

export interface LegacyDocument {
  rkey: string;
  cid: string;
  path: string | null;
  publishedAt: string | null;
  title: string;
  markdown: string | null;
  updatedAt: string | null;
}

export interface LegacySource {
  notes(): Promise<LegacyListing>;
  documents(publicationUri: string): Promise<LegacyDocument[]>;
  delete(rkey: string, cid: string): Promise<boolean>;
}

type LegacyPayload = Omit<LegacyNote, "rkey" | "cid" | "uri">;

function markpubText(content: unknown): string | null {
  const { $type, text } = (content ?? {}) as {
    $type?: unknown;
    text?: { markdown?: unknown; textBlob?: unknown };
  };
  if ($type !== "at.markpub.markdown" || text?.textBlob !== undefined) return null;
  return typeof text?.markdown === "string" ? text.markdown : null;
}

export class AtprotoLegacySource implements LegacySource {
  constructor(
    private readonly client: AtpClient,
    private readonly key: CryptoKey,
  ) {}

  async notes(): Promise<LegacyListing> {
    const listed: LegacyListing = { rkeys: new Set(), notes: [] };
    for (const rec of await listAll(this.client, LEGACY_NOTE_COLLECTION)) {
      listed.rkeys.add(rec.rkey);
      const data = (rec.value as { data?: { $bytes?: unknown } }).data?.$bytes;
      if (typeof data !== "string") continue;
      try {
        const note = await decryptJson<LegacyPayload>(data, this.key);
        listed.notes.push({ ...note, rkey: rec.rkey, cid: rec.cid, uri: rec.uri });
      } catch (err) {
        console.warn(`[pds-sync] could not decrypt ${rec.uri}:`, err);
      }
    }
    return listed;
  }

  async documents(publicationUri: string): Promise<LegacyDocument[]> {
    return (await listAll(this.client, DOCUMENT_COLLECTION))
      .filter(({ value }) => value.site === publicationUri)
      .map(({ rkey, cid, value }) => ({
        rkey,
        cid,
        path: typeof value.path === "string" ? value.path : null,
        publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : null,
        title: typeof value.title === "string" ? value.title : "",
        markdown: markpubText(value.content),
        updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
      }));
  }

  async delete(rkey: string, cid: string): Promise<boolean> {
    try {
      await this.client.deleteRecord({ collection: LEGACY_NOTE_COLLECTION, rkey, swapRecord: cid });
      return true;
    } catch (err) {
      if (err instanceof XrpcError && err.code === "InvalidSwap") return false;
      throw err;
    }
  }
}
