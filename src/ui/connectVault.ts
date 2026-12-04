import { type App, Notice, Setting } from "obsidian";
import type { AtpClient, SpaceRef } from "../atproto/client";
import {
  createVaultKey,
  type KeyWrap,
  unlockWithPassphrase,
  unlockWithRecovery,
} from "../codec/wraps";
import { createVaultSpace, listVaultSpaces, vaultIdOf } from "../remote/space";
import {
  type CodecMode,
  openVaultName,
  readVaultMeta,
  sealVaultName,
  spaceHasFiles,
  type VaultMeta,
  writeVaultMeta,
} from "../remote/vaultMeta";
import { PLAIN_WARNING, StepModal } from "./steps";
import { errorMessage } from "../util/errors";

export interface VaultConnection {
  space: SpaceRef;
  codec: CodecMode;
  name: string;
  vaultKey: Uint8Array | null;
}

export interface ConnectVaultOptions {
  current: SpaceRef | "";
  unlock: SpaceRef | "";
  defaultName: string;
  connect: (connection: VaultConnection) => Promise<void>;
}

type EncryptedMeta = Extract<VaultMeta, { codec: "encrypting" }>;
type NewVault = { target: SpaceRef | null; plainOnly: boolean; name: string };
type CreatedKey = Awaited<ReturnType<typeof createVaultKey>>;

export class ConnectVaultModal extends StepModal {
  constructor(
    app: App,
    private readonly client: AtpClient,
    private readonly opts: ConnectVaultOptions,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Connect vault");
    if (this.opts.unlock) void this.openUnlock(this.opts.unlock);
    else void this.pick();
  }

  private async pick(): Promise<void> {
    const el = this.page(
      this.opts.current
        ? "Switch to another vault space, or create a new one. This vault's files will sync into the one you pick."
        : "Connect this vault to a vault space on your PDS, or create a new one.",
    );
    const loading = el.createDiv({
      text: "Looking for your vaults…",
      cls: "setting-item-description",
    });
    let entries: { space: SpaceRef; meta: VaultMeta | null | Error }[];
    try {
      const spaces = await listVaultSpaces(this.client);
      entries = await Promise.all(
        spaces.map(async (space) => ({
          space,
          meta: await readVaultMeta(this.client, space).catch(
            (err: unknown) => new Error(errorMessage(err)),
          ),
        })),
      );
    } catch (err) {
      loading.setText(`Couldn't list your vaults: ${errorMessage(err)}`);
      loading.addClass("mod-warning");
      return;
    }
    loading.remove();
    for (const { space, meta } of entries) {
      const id = vaultIdOf(space);
      const row = new Setting(el);
      if (meta instanceof Error) {
        row.setName(`Vault ${id}`).setDesc(meta.message);
        continue;
      }
      row.setName(
        meta === null
          ? `Unfinished vault ${id}`
          : meta.codec === "plain"
            ? meta.name || id
            : "Encrypted vault",
      );
      row.setDesc(
        meta === null
          ? `Not set up yet · ${id}`
          : `${meta.codec === "plain" ? "Not encrypted" : "Encrypted, name shown after unlock"} · ${id}`,
      );
      const isCurrent = space === this.opts.current;
      row.addButton((b) =>
        b
          .setButtonText(isCurrent ? "Connected" : meta === null ? "Set up" : "Connect")
          .setDisabled(isCurrent)
          .onClick(() => void this.choose(space, meta)),
      );
    }
    new Setting(el)
      .setName("Create a new vault")
      .setDesc(
        entries.length > 0
          ? "Start an empty vault space for this vault."
          : "You have no vaults yet.",
      )
      .addButton((b) =>
        b
          .setButtonText("Create…")
          .setCta()
          .onClick(() =>
            this.create({ target: null, plainOnly: false, name: this.opts.defaultName }),
          ),
      );
  }

  private async choose(space: SpaceRef, meta: VaultMeta | null): Promise<void> {
    if (meta?.codec === "encrypting") return this.unlock(space, meta);
    if (this.busy) return;
    this.busy = true;
    try {
      if (meta?.codec === "plain") {
        await this.finish(() =>
          this.opts.connect({ space, codec: "plain", name: meta.name, vaultKey: null }),
        );
        return;
      }
      const plainOnly = await spaceHasFiles(this.client, space);
      this.create({ target: space, plainOnly, name: this.opts.defaultName });
    } catch (err) {
      new Notice(`PDS Sync: ${errorMessage(err)}`);
    } finally {
      this.busy = false;
    }
  }

  private create(
    vault: NewVault,
    mode: CodecMode = vault.plainOnly ? "plain" : "encrypting",
  ): void {
    const el = this.page(
      vault.target
        ? `Set up vault space ${vaultIdOf(vault.target)}.`
        : "Create a new vault space on your PDS.",
    );
    new Setting(el)
      .setName("Vault name")
      .setDesc("Shown when you connect another device.")
      .addText((t) =>
        t.setValue(vault.name).onChange((v) => {
          vault.name = v;
        }),
      );
    new Setting(el).setName("Encryption").addDropdown((d) => {
      d.addOption("encrypting", "Encrypt (recommended)");
      d.addOption("plain", "Don't encrypt");
      d.setValue(mode).setDisabled(vault.plainOnly);
      d.onChange((v) => this.create(vault, v as CodecMode));
    });
    const about = el.createDiv({ cls: "setting-item-description" });
    if (mode === "encrypting") {
      about.setText(
        "Only your devices can read this vault. You'll set a passphrase and get a recovery key. Your PDS host sees only encrypted data and its size.",
      );
    } else {
      about.setText(PLAIN_WARNING);
      about.addClass("mod-warning");
    }
    if (vault.plainOnly) {
      el.createDiv({
        text: "This space already holds unencrypted files, so it stays unencrypted.",
        cls: "setting-item-description",
      });
    }
    this.footer(
      el,
      () => void this.pick(),
      "Continue",
      async () => {
        const name = vault.name.trim();
        if (!name) throw new Error("Give the vault a name.");
        vault.name = name;
        if (mode === "encrypting") return this.passphrase(vault);
        await this.finish(async () => {
          const space = vault.target ?? (await createVaultSpace(this.client));
          await writeVaultMeta(this.client, space, { codec: "plain", name, wraps: [] });
          await this.opts.connect({ space, codec: "plain", name, vaultKey: null });
        });
      },
    );
  }

  private passphrase(vault: NewVault): void {
    this.passphraseStep(
      "Choose a passphrase. You'll enter it once on each new device.",
      () => this.create(vault, "encrypting"),
      "Continue",
      async (passphrase, button) => {
        button.setText("Creating key…");
        this.recovery(vault, await createVaultKey(passphrase));
      },
    );
  }

  private recovery(vault: NewVault, key: CreatedKey): void {
    this.recoveryStep(
      "Save your recovery key. If you forget your passphrase, it's the only way back in. It won't be shown again.",
      key.recoveryCode,
      () => this.passphrase(vault),
      "Create vault",
      () =>
        this.finish(async () => {
          const space = vault.target ?? (await createVaultSpace(this.client));
          const sealedName = await sealVaultName(key.vaultKey, space, vault.name);
          await writeVaultMeta(this.client, space, {
            codec: "encrypting",
            sealedName,
            wraps: key.wraps,
          });
          await this.opts.connect({
            space,
            codec: "encrypting",
            name: vault.name,
            vaultKey: key.vaultKey,
          });
        }),
    );
  }

  private async openUnlock(space: SpaceRef): Promise<void> {
    const el = this.page("Loading vault…");
    try {
      const meta = await readVaultMeta(this.client, space);
      if (meta?.codec === "encrypting") return this.unlock(space, meta);
      el.setText("This vault isn't encrypted or isn't set up.");
    } catch (err) {
      el.setText(`Couldn't read the vault: ${errorMessage(err)}`);
    }
    el.addClass("mod-warning");
  }

  private unlock(space: SpaceRef, meta: EncryptedMeta, useRecovery = false): void {
    const el = this.page(
      useRecovery
        ? "Enter the vault's recovery key. You only do this once on this device."
        : "Enter the vault's passphrase. You only do this once on this device.",
    );
    let secret = "";
    new Setting(el).setName(useRecovery ? "Recovery key" : "Passphrase").addText((t) => {
      if (useRecovery) t.setPlaceholder("XXXX-XXXX-…");
      else t.inputEl.type = "password";
      t.onChange((v) => (secret = v));
    });
    el.createEl("a", {
      text: useRecovery ? "Use the passphrase instead" : "Use the recovery key instead",
      href: "#",
    }).addEventListener("click", (e) => {
      e.preventDefault();
      this.unlock(space, meta, !useRecovery);
    });
    this.footer(
      el,
      () => void this.pick(),
      "Unlock",
      async (button) => {
        button.setText("Unlocking…");
        const vaultKey = await unlockWith(meta.wraps, secret, useRecovery);
        const name = await openVaultName(vaultKey, space, meta.sealedName);
        await this.finish(() => this.opts.connect({ space, codec: "encrypting", name, vaultKey }));
      },
    );
  }

  private async finish(connect: () => Promise<void>): Promise<void> {
    await connect();
    this.close();
  }
}

function unlockWith(wraps: KeyWrap[], secret: string, useRecovery: boolean): Promise<Uint8Array> {
  return useRecovery ? unlockWithRecovery(wraps, secret) : unlockWithPassphrase(wraps, secret);
}
