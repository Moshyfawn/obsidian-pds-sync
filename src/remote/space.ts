import { toBase64 } from "@atcute/multibase";
import { type AtpClient, type RepoOp, type SpaceRef, XrpcError } from "../atproto/client";
import { FILE_COLLECTION, VAULT_SPACE_TYPE } from "../atproto/scopes";
import { fromBase64 } from "../codec/aead";
import { tidTime } from "../util/tid";
import type { BlobRef, Payload, Remote, RemoteChanges, RemoteListing, RemoteOp } from "./remote";

const BLOB_MIME = "application/octet-stream";
const PAGE = 1000;
const FALLBACK_BLOB_LIMIT = 5 * 1024 * 1024;
const NO_REV = "";
const DAMAGED_FILE = "A file in your remote vault is damaged.";

export class SpacesUnsupportedError extends Error {
  constructor() {
    super("Your hosting provider doesn't support spaces yet.");
    this.name = "SpacesUnsupportedError";
  }
}

export class SpaceRemote implements Remote {
  private limit: Promise<number> | null = null;

  constructor(
    private readonly client: AtpClient,
    private readonly space: SpaceRef,
  ) {}

  put(rkey: string, payload: Payload): Promise<void> {
    return supported(async () => {
      await this.client.putRecord({
        space: this.space,
        collection: FILE_COLLECTION,
        rkey,
        record: toRecord(payload),
      });
    });
  }

  delete(rkey: string): Promise<void> {
    return supported(async () => {
      await this.client.deleteRecord({ space: this.space, collection: FILE_COLLECTION, rkey });
    });
  }

  changesSince(rev: string): Promise<RemoteChanges> {
    return supported(async () => {
      const latest = new Map<string, RepoOp>();
      let seen = 0;
      let head: string;
      let cursor: string | undefined;
      try {
        do {
          const page = await this.client.listRepoOps(this.space, {
            since: rev === NO_REV ? undefined : rev,
            cursor,
            limit: PAGE,
          });
          seen += page.ops.length;
          for (const op of page.ops) {
            if (op.collection !== FILE_COLLECTION) continue;
            latest.delete(op.rkey);
            latest.set(op.rkey, op);
          }
          head = page.rev;
          cursor = page.cursor;
        } while (cursor);
      } catch (err) {
        if (isXrpc(err, "RepoNotFound") && rev === NO_REV)
          return { truncated: false, rev, ops: [] };
        if (isXrpc(err, "RepoNotFound") || isXrpc(err, "InvalidCursor")) return { truncated: true };
        throw err;
      }
      if (rev !== NO_REV && seen === 0 && head !== rev) return { truncated: true };
      const ops: RemoteOp[] = [];
      for (const op of latest.values()) ops.push(await this.toOp(op));
      return { truncated: false, rev: head, ops };
    });
  }

  listAll(): Promise<RemoteListing> {
    return supported(async () => {
      const rev = await this.latestRev();
      const records = [];
      let cursor: string | undefined;
      do {
        const page = await this.client.listRecords({
          space: this.space,
          collection: FILE_COLLECTION,
          limit: PAGE,
          cursor,
        });
        for (const record of page.records)
          records.push({ rkey: record.rkey, payload: toPayload(record.value) });
        cursor = page.cursor;
      } while (cursor);
      return { rev, records };
    });
  }

  blobLimit(): Promise<number> {
    if (!this.limit) {
      this.limit = supported(
        async () => (await this.client.describeServer()).blobUploadLimit ?? FALLBACK_BLOB_LIMIT,
      );
      this.limit.catch(() => {
        this.limit = null;
      });
    }
    return this.limit;
  }

  putBlob(data: Uint8Array): Promise<BlobRef> {
    return supported(async () => {
      const blob = await this.client.uploadBlob(data, BLOB_MIME);
      return { cid: blob.ref.$link, size: blob.size };
    });
  }

  getBlob(ref: BlobRef): Promise<Uint8Array> {
    return supported(() => this.client.getBlob(this.space, ref.cid));
  }

  private async latestRev(): Promise<string> {
    try {
      return await this.client.latestRev(this.space);
    } catch (err) {
      if (isXrpc(err, "RepoNotFound")) return NO_REV;
      throw err;
    }
  }

  private async toOp(op: RepoOp): Promise<RemoteOp> {
    if (op.cid === null) return { type: "delete", rkey: op.rkey };
    const value =
      op.value ??
      (
        await this.client.getRecord({
          space: this.space,
          collection: FILE_COLLECTION,
          rkey: op.rkey,
        })
      )?.value;
    if (!value) return { type: "delete", rkey: op.rkey };
    return { type: "put", rkey: op.rkey, payload: toPayload(value) };
  }
}

export function listVaultSpaces(client: AtpClient): Promise<SpaceRef[]> {
  return supported(async () => {
    const spaces: SpaceRef[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listSpaces({ spaceType: VAULT_SPACE_TYPE, limit: 100, cursor });
      spaces.push(...page.spaces.map((s) => s.space));
      cursor = page.cursor;
    } while (cursor);
    return spaces;
  });
}

export function lastWritten(client: AtpClient, space: SpaceRef): Promise<Date | null> {
  return supported(async () => {
    try {
      return tidTime(await client.latestRev(space));
    } catch (err) {
      if (isXrpc(err, "RepoNotFound")) return null;
      throw err;
    }
  });
}

export function createVaultSpace(client: AtpClient): Promise<SpaceRef> {
  return supported(() => client.createSpace({ spaceType: VAULT_SPACE_TYPE, skey: newVaultId() }));
}

export function vaultIdOf(space: SpaceRef): string {
  return space.split("/")[3] ?? "";
}

export function spaceOwner(space: SpaceRef): string {
  return space.split("/")[1] ?? "";
}

function toRecord(payload: Payload): Record<string, unknown> {
  return {
    $type: FILE_COLLECTION,
    data: { $bytes: toBase64(payload.bytes) },
    blobs: payload.blobs.map((b) => ({
      $type: "blob",
      ref: { $link: b.cid },
      mimeType: BLOB_MIME,
      size: b.size,
    })),
  };
}

function toPayload(value: Record<string, unknown>): Payload {
  const data = (value.data as { $bytes?: unknown } | undefined)?.$bytes;
  if (typeof data !== "string") throw new Error(DAMAGED_FILE, { cause: "file record has no data" });
  const blobs = Array.isArray(value.blobs) ? value.blobs : [];
  return {
    bytes: fromBase64(data),
    blobs: blobs.map((b: { ref?: { $link?: unknown }; size?: unknown }) => {
      if (typeof b.ref?.$link !== "string" || typeof b.size !== "number") {
        throw new Error(DAMAGED_FILE, { cause: "file record has a malformed blob ref" });
      }
      return { cid: b.ref.$link, size: b.size };
    }),
  };
}

export async function supported<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw spacesUnsupported(err) ? new SpacesUnsupportedError() : err;
  }
}

function spacesUnsupported(err: unknown): boolean {
  if (!(err instanceof XrpcError)) return false;
  return (
    err.status === 501 ||
    err.status === 404 ||
    err.code === "MethodNotImplemented" ||
    /No service configured|rpc:com\.atproto\.space/.test(err.message)
  );
}

function isXrpc(err: unknown, code: string): boolean {
  return err instanceof XrpcError && err.code === code;
}

const KEY_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

function newVaultId(): string {
  return [...crypto.getRandomValues(new Uint8Array(13))]
    .map((b) => KEY_ALPHABET[b % KEY_ALPHABET.length])
    .join("");
}
