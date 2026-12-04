import { toBase32 } from "@atcute/multibase";

const CIDV1_RAW_SHA256 = [0x01, 0x55, 0x12, 0x20];

export async function blobCid(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return `b${toBase32(new Uint8Array([...CIDV1_RAW_SHA256, ...digest]))}`;
}
