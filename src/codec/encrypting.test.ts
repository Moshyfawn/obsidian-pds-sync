import { expect, test } from "bun:test";
import type { FileState } from "./codec";
import { EncryptingCodec } from "./encrypting";
import {
  type KeyWrap,
  changePassphrase,
  createVaultKey,
  issueRecovery,
  replaceWrap,
  unlockWithPassphrase,
  unlockWithRecovery,
} from "./wraps";

const text = (s: string) => new TextEncoder().encode(s);

const note: FileState = {
  path: "journal/2026-12-03.md",
  kind: "markdown",
  parent: null,
  content: { inline: text("# Today\n\nNothing the operator should read.\n") },
};

const atmobin: KeyWrap = {
  kind: "atmobin",
  params: { grant: "at://did:plc:x/lol.atmobin.pass.grant/1" },
  wrapped: "AAEC",
};

test("a passphrase change or a re-issued recovery key re-wraps the vault key, leaving records and other wraps alone", async () => {
  const created = await createVaultKey("correct horse");
  const record = await new EncryptingCodec(created.vaultKey, "vault-1").encode("3lnote", note);
  const changed = await changePassphrase(
    [...created.wraps, atmobin],
    created.vaultKey,
    "battery staple",
  );
  const issued = await issueRecovery(created.vaultKey);
  const wraps = replaceWrap(changed, issued.wrap);

  expect(wraps).toContainEqual(atmobin);
  await expect(unlockWithPassphrase(wraps, "correct horse")).rejects.toThrow("Wrong passphrase");
  await expect(unlockWithRecovery(wraps, created.recoveryCode)).rejects.toThrow(
    "Wrong recovery key",
  );
  expect(await unlockWithRecovery(wraps, issued.recoveryCode)).toEqual(created.vaultKey);
  const reopened = new EncryptingCodec(
    await unlockWithPassphrase(wraps, "battery staple"),
    "vault-1",
  );
  expect(await reopened.decode("3lnote", record)).toEqual(note);
});

test("a record or blob ciphertext moved to another rkey fails to decrypt", async () => {
  const codec = new EncryptingCodec(crypto.getRandomValues(new Uint8Array(32)), "vault-1");
  const record = await codec.encode("3lnote", note);
  const blob = await codec.sealBlob("3lnote", text("%PDF-1.7 private attachment"));

  expect(new TextDecoder().decode(await codec.openBlob("3lnote", blob))).toBe(
    "%PDF-1.7 private attachment",
  );
  await expect(codec.decode("3lother", record)).rejects.toThrow();
  await expect(codec.openBlob("3lother", blob)).rejects.toThrow();
  await expect(
    new EncryptingCodec(new Uint8Array(32), "vault-1").decode("3lnote", record),
  ).rejects.toThrow();
});

// Fixed 2.0 bytes: every future version must still open these.
const golden = {
  vaultId: "golden-vault",
  rkey: "3mgoldennote",
  vaultKey: "KaR934bs+LCVCwaNYBkUQFjZpQFNo7lF+zLm3LFoAeQ=",
  passphrase: "correct horse battery staple",
  recoveryCode: "4G43-ZGWY-41QB-99EE-6PZS-VEBM-3BJQ-23YY",
  passphraseWrap: {
    kind: "passphrase",
    params: { salt: "SKkUqp/jT6kCo9MreHyk+g==", memoryKiB: 65_536, iterations: 3, parallelism: 1 },
    wrapped: "AZ2sFn42aCD6A2XcT0XuNSNvYszbYxvYTUQdr328T+H0llY6vQx7kyabd6tPvH+U7U9Gt9+BK2Ik2N5rqQ==",
  },
  recoveryWrap: {
    kind: "recovery",
    params: {},
    wrapped: "AfAInwU0TTymwnUYV5Mbz9BHsaiMGkmkIecpjBfO5nrq5QaGzoWvplQrZUUdRQITWeLKsep712zGgGHlmA==",
  },
  record:
    "ARGq4KjzvME4LPEgV9cPDzpw1O2YdwR/9xFoxmcxCbnt8hkykjruSGEaY0qJ360esgduNYeWM7PuSjPnKZ0LkAfYhJPS0oDfvGWJxdLqHakKbk8kSzC4uIXgojPc4t7HtuigOzCJo1fYmbujiShvSOQEcOBWa7LAUqmxA5lJp9jSbITxTRa8vICz+thWcJqcoWE/3Dix+dFdj4sqSzxSEaVrfcoCKBUBeeuprFia5V7VWIN7APy/gk3G9BoIQma16Ffwq/R/h0i/p+0=",
  blob: "AZhjH50fLUTDwZ86h1Gfkf5gJNDGsdHFMOpF2RPMItMG62l2gi8A//vVCvL+8Q==",
  tombstone:
    "AT9mhzQrv1UV1ZgK+uipbBROnLZdKEXzRkg5ADpuU683yQJciyq48DcY+rnpTq5ch2dPl0E0zs80Zz/j3q0qI7gTQ2fufsRuS1STQALUtdw+qg9he7VqmNlrFEl2fzMqjhf7HwXz2RPmVRxrCi8sX8ZJiQIWV/XM+ub3Oz29ebi6iEwpOPlhTV8oIEnssoas6O2m9Ejw99XSFelv1PqU1owgR0MyUgIZo7jcAR+VgfUMhq4Hn4SOj0hIN0N/N5VhLQWbkEP+9nX1R6270Z3VeUTdezXYthiJTmKvSZWwC6c3gCXFvGwWOZ9zNlT2wkiuMt51kdokED5ixzzVkg0Uk41RDCRGpiC4fFPv7wMUjUXqlk3cxjsu7e1CHb57",
};

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.codePointAt(0) ?? 0);

test("golden 2.0 bytes still open: wraps through the passphrase or recovery key, a record, a blob and a tombstone", async () => {
  const wraps = [golden.recoveryWrap, atmobin, golden.passphraseWrap];
  expect(await unlockWithPassphrase(wraps, golden.passphrase)).toEqual(bytes(golden.vaultKey));
  expect(await unlockWithRecovery(wraps, golden.recoveryCode)).toEqual(bytes(golden.vaultKey));
  expect(await unlockWithRecovery(wraps, "4g43 zgwy 41qb 99ee 6pzs vebm 3bjq 23yy")).toEqual(
    bytes(golden.vaultKey),
  );

  const codec = new EncryptingCodec(bytes(golden.vaultKey), golden.vaultId);
  expect(await codec.decode(golden.rkey, { bytes: bytes(golden.record), blobs: [] })).toEqual({
    path: "Golden/Vector.md",
    kind: "markdown",
    parent: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    content: { inline: text("# Golden\n\nPDS Sync 2.0 must always open this.\n") },
  });
  expect(await codec.openBlob(golden.rkey, bytes(golden.blob))).toEqual(text("golden blob bytes"));
  expect(await codec.decode(golden.rkey, { bytes: bytes(golden.tombstone), blobs: [] })).toEqual({
    deleted: Date.UTC(2026, 11, 3),
    parent: "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    ancestors: [
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      "486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7",
    ],
  });
  await expect(
    codec.decode("3mothernote", { bytes: bytes(golden.record), blobs: [] }),
  ).rejects.toThrow();
});
