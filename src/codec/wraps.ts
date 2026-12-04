import { toBase64Pad } from "@atcute/multibase";
import { argon2id } from "hash-wasm";
import { associatedData, fromBase64, importAesKey, open, seal } from "./aead";

export interface KeyWrap {
  kind: string;
  params: Record<string, unknown>;
  wrapped: string;
}

interface PassphraseParams {
  salt: string;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
}

const VAULT_KEY_BYTES = 32;
const SALT_BYTES = 16;
const RECOVERY_SECRET_BYTES = 20;
const ARGON2 = { memoryKiB: 65_536, iterations: 3, parallelism: 1 };
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export async function createVaultKey(passphrase: string) {
  const vaultKey = crypto.getRandomValues(new Uint8Array(VAULT_KEY_BYTES));
  const recovery = await issueRecovery(vaultKey);
  return {
    vaultKey,
    wraps: [await passphraseWrap(vaultKey, passphrase), recovery.wrap],
    recoveryCode: recovery.recoveryCode,
  };
}

export async function changePassphrase(
  wraps: KeyWrap[],
  vaultKey: Uint8Array,
  passphrase: string,
): Promise<KeyWrap[]> {
  return replaceWrap(wraps, await passphraseWrap(vaultKey, passphrase));
}

export async function issueRecovery(vaultKey: Uint8Array) {
  const secret = crypto.getRandomValues(new Uint8Array(RECOVERY_SECRET_BYTES));
  return {
    wrap: await wrapKey("recovery", {}, vaultKey, await recoveryKek(secret)),
    recoveryCode: formatRecoveryCode(secret),
  };
}

export function replaceWrap(wraps: KeyWrap[], next: KeyWrap): KeyWrap[] {
  return [...wraps.filter((w) => w.kind !== next.kind), next];
}

export async function unlockWithPassphrase(
  wraps: KeyWrap[],
  passphrase: string,
): Promise<Uint8Array> {
  const wrap = findWrap(wraps, "passphrase");
  const kek = await passphraseKek(passphrase, wrap.params as unknown as PassphraseParams);
  return unwrap(wrap, kek, "Wrong passphrase");
}

export async function unlockWithRecovery(
  wraps: KeyWrap[],
  recoveryCode: string,
): Promise<Uint8Array> {
  const wrap = findWrap(wraps, "recovery");
  return unwrap(wrap, await recoveryKek(parseRecoveryCode(recoveryCode)), "Wrong recovery key");
}

async function passphraseWrap(vaultKey: Uint8Array, passphrase: string): Promise<KeyWrap> {
  const params: PassphraseParams = {
    salt: toBase64Pad(crypto.getRandomValues(new Uint8Array(SALT_BYTES))),
    ...ARGON2,
  };
  return wrapKey("passphrase", { ...params }, vaultKey, await passphraseKek(passphrase, params));
}

async function passphraseKek(passphrase: string, params: PassphraseParams): Promise<CryptoKey> {
  const { salt, memoryKiB, iterations, parallelism } = params;
  if (typeof salt !== "string" || ![memoryKiB, iterations, parallelism].every(Number.isInteger)) {
    throw new Error("Malformed passphrase wrap");
  }
  const raw = await argon2id({
    password: passphrase.normalize("NFC"),
    salt: fromBase64(salt),
    memorySize: memoryKiB,
    iterations,
    parallelism,
    hashLength: VAULT_KEY_BYTES,
    outputType: "binary",
  });
  return importAesKey(raw);
}

async function recoveryKek(secret: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new Uint8Array(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: new TextEncoder().encode("pds-sync recovery"),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function wrapKey(
  kind: string,
  params: Record<string, unknown>,
  vaultKey: Uint8Array,
  kek: CryptoKey,
): Promise<KeyWrap> {
  return {
    kind,
    params,
    wrapped: toBase64Pad(await seal(kek, vaultKey, associatedData("wrap", kind))),
  };
}

async function unwrap(wrap: KeyWrap, kek: CryptoKey, failure: string): Promise<Uint8Array> {
  try {
    return await open(kek, fromBase64(wrap.wrapped), associatedData("wrap", wrap.kind));
  } catch {
    throw new Error(failure);
  }
}

function findWrap(wraps: KeyWrap[], kind: string): KeyWrap {
  const found = wraps.find((w) => w.kind === kind);
  if (!found) throw new Error(`This vault has no ${kind} wrap`);
  return found;
}

function formatRecoveryCode(secret: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of secret) {
    value = ((value << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(value >>> bits) & 31];
    }
  }
  return out.match(/.{1,4}/g)!.join("-");
}

function parseRecoveryCode(code: string): Uint8Array {
  const symbols = code
    .toUpperCase()
    .replaceAll(/[^0-9A-Z]/g, "")
    .replaceAll("O", "0")
    .replaceAll(/[IL]/g, "1");
  if (symbols.length !== (RECOVERY_SECRET_BYTES * 8) / 5) throw new Error("Wrong recovery key");
  const out = new Uint8Array(RECOVERY_SECRET_BYTES);
  let bits = 0;
  let value = 0;
  let i = 0;
  for (const symbol of symbols) {
    const digit = CROCKFORD.indexOf(symbol);
    if (digit < 0) throw new Error("Wrong recovery key");
    value = ((value << 5) | digit) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[i++] = (value >>> bits) & 0xff;
    }
  }
  return out;
}
