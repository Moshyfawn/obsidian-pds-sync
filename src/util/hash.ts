import { toBase16 } from "@atcute/multibase";

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  return toBase16(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
