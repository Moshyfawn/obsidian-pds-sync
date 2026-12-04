import { argon2id } from "hash-wasm";
import { fromBase64 } from "../codec/aead";

const IV_BYTES = 12;

export async function deriveLegacyKey(passphrase: string, did: string): Promise<Uint8Array> {
  const salt = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pds-sync:${did}`)),
  );
  return argon2id({
    password: passphrase,
    salt,
    iterations: 1,
    parallelism: 1,
    memorySize: 47_104,
    hashLength: 32,
    outputType: "binary",
  });
}

export function importLegacyKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new Uint8Array(raw), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function decryptJson<T = unknown>(blob: string, key: CryptoKey): Promise<T> {
  const bytes = fromBase64(blob);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, IV_BYTES) },
    key,
    bytes.slice(IV_BYTES),
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}
