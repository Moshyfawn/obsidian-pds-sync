import { toBase64 } from "@atcute/multibase";
import type { AtpClient, SpaceRef } from "../atproto/client";
import { FILE_COLLECTION, VAULT_META_COLLECTION } from "../atproto/scopes";
import { associatedData, fromBase64, importAesKey, open, seal } from "../codec/aead";
import type { KeyWrap } from "../codec/wraps";
import { supported, vaultIdOf } from "./space";

export type CodecMode = "encrypting" | "plain";

interface MetaCommon {
  wraps: KeyWrap[];
  createdOn?: string;
}

export type VaultMeta =
  | (MetaCommon & { codec: "plain"; name: string })
  | (MetaCommon & { codec: "encrypting"; sealedName: Uint8Array; changingFrom?: "plain" });

const RKEY = "self";

export function readVaultMeta(client: AtpClient, space: SpaceRef): Promise<VaultMeta | null> {
  return supported(async () => {
    const record = await client.getRecord({ space, collection: VAULT_META_COLLECTION, rkey: RKEY });
    return record ? parseVaultMeta(record.value) : null;
  });
}

export function writeVaultMeta(client: AtpClient, space: SpaceRef, meta: VaultMeta): Promise<void> {
  return supported(async () => {
    const createdOn = meta.createdOn ?? (await storedCreatedOn(client, space));
    await client.putRecord({
      space,
      collection: VAULT_META_COLLECTION,
      rkey: RKEY,
      record: toRecord({ ...meta, createdOn }),
    });
  });
}

async function storedCreatedOn(client: AtpClient, space: SpaceRef): Promise<string | undefined> {
  const record = await client.getRecord({ space, collection: VAULT_META_COLLECTION, rkey: RKEY });
  const createdOn = record?.value.createdOn;
  return typeof createdOn === "string" && createdOn ? createdOn : undefined;
}

export function spaceHasFiles(client: AtpClient, space: SpaceRef): Promise<boolean> {
  return supported(async () => {
    const page = await client.listRecords({ space, collection: FILE_COLLECTION, limit: 1 });
    return page.records.length > 0;
  });
}

export async function sealVaultName(
  vaultKey: Uint8Array,
  space: SpaceRef,
  name: string,
): Promise<Uint8Array> {
  return seal(await importAesKey(vaultKey), new TextEncoder().encode(name), nameAad(space));
}

export async function openVaultName(
  vaultKey: Uint8Array,
  space: SpaceRef,
  sealed: Uint8Array,
): Promise<string> {
  return new TextDecoder().decode(await open(await importAesKey(vaultKey), sealed, nameAad(space)));
}

function nameAad(space: SpaceRef): Uint8Array<ArrayBuffer> {
  return associatedData(vaultIdOf(space), RKEY, "name");
}

function toRecord(meta: VaultMeta): Record<string, unknown> {
  const common = {
    $type: VAULT_META_COLLECTION,
    codec: meta.codec,
    wraps: meta.wraps,
    ...(meta.createdOn && { createdOn: meta.createdOn }),
  };
  return meta.codec === "plain"
    ? { ...common, name: meta.name }
    : {
        ...common,
        sealedName: { $bytes: toBase64(meta.sealedName) },
        ...(meta.changingFrom && { changingFrom: meta.changingFrom }),
      };
}

function parseVaultMeta(value: Record<string, unknown>): VaultMeta {
  const wraps = Array.isArray(value.wraps) ? value.wraps.filter(isWrap) : [];
  const createdOn =
    typeof value.createdOn === "string" && value.createdOn ? { createdOn: value.createdOn } : {};
  if (value.codec === "plain") {
    const name = typeof value.name === "string" ? value.name : "";
    return { codec: "plain", name, wraps, ...createdOn };
  }
  if (value.codec === "encrypting") {
    const sealed = (value.sealedName as { $bytes?: unknown } | undefined)?.$bytes;
    if (typeof sealed !== "string") throw new Error("This vault's details are damaged.");
    const changing = value.changingFrom === "plain" ? { changingFrom: "plain" as const } : {};
    return {
      codec: "encrypting",
      sealedName: fromBase64(sealed),
      wraps,
      ...changing,
      ...createdOn,
    };
  }
  throw new Error("This vault uses a newer format, so update PDS Sync to read it.");
}

function isWrap(w: unknown): w is KeyWrap {
  if (typeof w !== "object" || w === null) return false;
  const { kind, params, wrapped } = w as Record<string, unknown>;
  return (
    typeof kind === "string" &&
    typeof params === "object" &&
    params !== null &&
    typeof wrapped === "string"
  );
}
