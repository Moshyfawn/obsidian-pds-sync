import { fromBase64Pad, fromBase64 as fromBase64Unpadded } from "@atcute/multibase";

const VERSION = 1;
const IV_BYTES = 12;

export function isSealed(bytes: Uint8Array): boolean {
  return bytes[0] === VERSION;
}

export function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new Uint8Array(raw), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export function associatedData(...parts: string[]): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(parts));
}

export async function seal(
  key: CryptoKey,
  plaintext: Uint8Array,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      new Uint8Array(plaintext),
    ),
  );
  const out = new Uint8Array(1 + IV_BYTES + sealed.length);
  out[0] = VERSION;
  out.set(iv, 1);
  out.set(sealed, 1 + IV_BYTES);
  return out;
}

export async function open(
  key: CryptoKey,
  bytes: Uint8Array,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  if (bytes[0] !== VERSION) throw new Error(`Unsupported ciphertext version ${bytes[0]}`);
  const iv = bytes.slice(1, 1 + IV_BYTES);
  const sealed = bytes.slice(1 + IV_BYTES);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, sealed),
  );
}

export function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  return b64.endsWith("=") ? fromBase64Pad(b64) : fromBase64Unpadded(b64);
}
