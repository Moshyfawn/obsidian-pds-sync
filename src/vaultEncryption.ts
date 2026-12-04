import { toBase64Pad } from "@atcute/multibase";
import { type App, Notice } from "obsidian";
import type { AtpClient, SpaceRef } from "./atproto/client";
import { fromBase64 } from "./codec/aead";
import type { Codec } from "./codec/codec";
import { EncryptingCodec } from "./codec/encrypting";
import { MixedCodec } from "./codec/mixed";
import { PlainCodec } from "./codec/plain";
import type { KeyWrap } from "./codec/wraps";
import { spaceOwner, vaultIdOf } from "./remote/space";
import {
  type CodecMode,
  openVaultName,
  readVaultMeta,
  sealVaultName,
  writeVaultMeta,
} from "./remote/vaultMeta";
import { readSecret, vaultKeySecretId, writeSecret } from "./secrets";
import type { PdsSyncSettings } from "./settings";
import type { EncryptionChange, EncryptionHost } from "./ui/encryption";

const CHANGED_ELSEWHERE =
  "This vault's encryption changed on another device, so sync and try again.";

export interface VaultEncryptionHost {
  app: App;
  client: AtpClient;
  settings(): PdsSyncSettings;
  space(): SpaceRef | "";
  saveSettings(): Promise<void>;
  stopSync(): Promise<void>;
  startSync(): void;
  syncNow(): void;
}

export class VaultEncryption implements EncryptionHost {
  private ops: Promise<unknown> = Promise.resolve();
  private plainAllowed = false;

  constructor(private readonly host: VaultEncryptionHost) {}

  vaultKey(space = this.host.space()): Uint8Array | null {
    if (!space) return null;
    const key = readSecret(this.host.app, vaultKeySecretId(vaultIdOf(space)));
    return key ? fromBase64(key) : null;
  }

  codecFor(space: SpaceRef): Codec | null {
    const key = this.vaultKey(space);
    const encrypting = key && new EncryptingCodec(key, vaultIdOf(space));
    if (this.host.settings().vaultCodec === "plain")
      return new MixedCodec(new PlainCodec(), encrypting ? [encrypting] : []);
    const plain = new PlainCodec();
    return (
      encrypting &&
      new MixedCodec(encrypting, [plain], (reader) => reader !== plain || this.plainAllowed)
    );
  }

  rewrapVaultKey(
    edit: (wraps: KeyWrap[], vaultKey: Uint8Array) => Promise<KeyWrap[]>,
  ): Promise<void> {
    return this.exclusive(async () => {
      const { client } = this.host;
      const space = this.host.space();
      const vaultKey = this.vaultKey();
      if (!space || !vaultKey) throw new Error("Unlock this vault first.");
      const meta = await readVaultMeta(client, space);
      if (meta?.codec !== "encrypting") throw new Error(CHANGED_ELSEWHERE);
      await openVaultName(vaultKey, space, meta.sealedName).catch(() => {
        throw new Error(CHANGED_ELSEWHERE);
      });
      await writeVaultMeta(client, space, { ...meta, wraps: await edit(meta.wraps, vaultKey) });
    });
  }

  async changeEncryption(change: EncryptionChange): Promise<void> {
    await this.exclusive(async () => {
      const { client } = this.host;
      const space = this.host.space();
      if (!space) throw new Error("Choose a remote vault first.");
      const meta = await readVaultMeta(client, space);
      const settings = this.host.settings();
      if (meta?.codec !== settings.vaultCodec) throw new Error(CHANGED_ELSEWHERE);
      const name = settings.vaultName;
      if (change.codec === "plain") {
        await writeVaultMeta(client, space, { codec: "plain", name, wraps: [] });
      } else {
        writeSecret(
          this.host.app,
          vaultKeySecretId(vaultIdOf(space)),
          toBase64Pad(change.vaultKey),
        );
        const sealedName = await sealVaultName(change.vaultKey, space, name);
        await writeVaultMeta(client, space, {
          codec: "encrypting",
          sealedName,
          wraps: change.wraps,
          changingFrom: "plain",
        });
        this.plainAllowed = true;
      }
      await this.adopt(change.codec, name);
    });
    this.host.syncNow();
  }

  follow(): Promise<void> {
    return this.exclusive(async () => {
      const { app, client } = this.host;
      const space = this.host.space();
      if (!space || spaceOwner(space) !== client.did) return;
      const meta = await readVaultMeta(client, space);
      if (!meta) return;
      const settings = this.host.settings();
      if (meta.codec === "plain") {
        if (settings.vaultCodec === "plain") return;
        await this.adopt("plain", meta.name || settings.vaultName);
        new Notice("PDS Sync: another device turned off end-to-end encryption for this vault.");
        return;
      }
      this.plainAllowed = meta.changingFrom === "plain";
      const key = this.vaultKey();
      const name = key ? await openVaultName(key, space, meta.sealedName).catch(() => null) : null;
      if (settings.vaultCodec === "encrypting" && (name !== null || !key)) return;
      if (key && name === null) writeSecret(app, vaultKeySecretId(vaultIdOf(space)), "");
      await this.adopt("encrypting", name ?? settings.vaultName);
      new Notice(
        name === null
          ? "PDS Sync: another device changed this vault's encryption, so unlock it in Settings → PDS Sync to keep syncing."
          : "PDS Sync: another device turned on end-to-end encryption for this vault.",
        10_000,
      );
    });
  }

  synced(otherMode: number | null): void {
    if (otherMode !== 0 || !this.plainAllowed) return;
    this.finishModeChange().catch((err) =>
      console.warn("[pds-sync] couldn't record the finished encryption change:", err),
    );
  }

  private finishModeChange(): Promise<void> {
    return this.exclusive(async () => {
      const { client } = this.host;
      const space = this.host.space();
      if (!space || !this.plainAllowed || this.host.settings().vaultCodec !== "encrypting") return;
      const meta = await readVaultMeta(client, space);
      if (meta?.codec === "encrypting" && meta.changingFrom) {
        await writeVaultMeta(client, space, {
          codec: "encrypting",
          sealedName: meta.sealedName,
          wraps: meta.wraps,
        });
      }
      this.plainAllowed = false;
    });
  }

  private async adopt(codec: CodecMode, name: string): Promise<void> {
    await this.host.stopSync();
    Object.assign(this.host.settings(), {
      vaultCodec: codec,
      vaultName: name,
      rescanPending: true,
    });
    await this.host.saveSettings();
    this.host.startSync();
  }

  private exclusive<T>(op: () => Promise<T>): Promise<T> {
    const result = this.ops.then(op);
    this.ops = result.catch(() => {});
    return result;
  }
}
