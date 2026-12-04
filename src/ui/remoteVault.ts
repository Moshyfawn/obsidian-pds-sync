import {
  type App,
  type ButtonComponent,
  ConfirmationModal,
  Notice,
  Setting,
  SettingPage,
} from "obsidian";
import type { AtpClient, SpaceRef } from "../atproto/client";
import {
  createVaultKey,
  type KeyWrap,
  unlockWithPassphrase,
  unlockWithRecovery,
} from "../codec/wraps";
import { createVaultSpace, lastWritten, listVaultSpaces } from "../remote/space";
import {
  type CodecMode,
  openVaultName,
  readVaultMeta,
  sealVaultName,
  spaceHasFiles,
  type VaultMeta,
  writeVaultMeta,
} from "../remote/vaultMeta";
import type { PdsSyncSettings } from "../settings";
import { PLAIN_WARNING, type StepBack, StepModal, Steps } from "./steps";
import { errorMessage } from "../util/errors";
import { timeAgo } from "../util/time";

export interface VaultConnection {
  space: SpaceRef;
  codec: CodecMode;
  name: string;
  vaultKey: Uint8Array | null;
}

export interface RemoteVaultHost {
  readonly client: AtpClient;
  readonly settings: Pick<PdsSyncSettings, "vaultName" | "vaultCodec">;
  readonly connectedSpace: SpaceRef | "";
  readonly vaultLocked: boolean;
  readonly deviceName: string;
  connectVault(connection: VaultConnection): Promise<void>;
  disconnectVault(): Promise<void>;
}

type EncryptedMeta = Extract<VaultMeta, { codec: "encrypting" }>;
type NewVault = {
  target: SpaceRef | null;
  plainOnly: boolean;
  name: string;
  mode: CodecMode;
};
type CreatedKey = Awaited<ReturnType<typeof createVaultKey>>;
type Entry = { space: SpaceRef; meta: VaultMeta | null | "unreadable"; synced: Date | null };

export class RemoteVaultFlow {
  constructor(
    private readonly app: App,
    private readonly host: RemoteVaultHost,
    private readonly steps: Steps,
  ) {}

  home(): void {
    const space = this.host.connectedSpace;
    if (!space) void this.list();
    else if (this.host.vaultLocked) void this.unlockCurrent(space);
    else this.connected();
  }

  private connected(): void {
    const el = this.steps.page(null);
    const { vaultName, vaultCodec } = this.host.settings;
    new Setting(el)
      .setName(vaultName)
      .setDesc(vaultCodec === "encrypting" ? "End-to-end encrypted" : "Not end-to-end encrypted")
      .addButton((b) => b.setButtonText("Disconnect").onClick(() => this.confirmDisconnect()));
  }

  private confirmDisconnect(): void {
    const name = this.host.settings.vaultName || "this remote vault";
    new ConfirmationModal(this.app)
      .setTitle(`Disconnect from ${name}?`)
      .setContent(
        "This vault stops syncing, and its files stay on this device and in your remote vault.",
      )
      .addButton((b) =>
        b
          .setButtonText("Disconnect")
          .setCta()
          .onClick(async () => {
            await this.host.disconnectVault();
            this.home();
          }),
      )
      .addCancelButton()
      .open();
  }

  private async list(): Promise<void> {
    if (!this.host.client.isLoggedIn) {
      this.steps.page("Sign in again to see your remote vaults.");
      return;
    }
    const el = this.steps.page(
      "Sync this vault with a remote vault in your account, or create one.",
    );
    const live = this.steps.watch();
    const loading = el.createDiv({
      text: "Looking for your remote vaults…",
      cls: "setting-item-description",
    });
    let entries: Entry[];
    try {
      entries = await this.entries();
    } catch (err) {
      if (!live()) return;
      loading.setText(`Couldn't load your remote vaults: ${errorMessage(err)}`);
      loading.addClass("mod-warning");
      return;
    }
    if (!live()) return;
    loading.remove();
    const latest = mostRecent(entries);
    for (const entry of entries) this.row(el, entry, entry === latest);
    new Setting(el)
      .setName("Create new vault")
      .setDesc(
        entries.length > 0
          ? "Upload this vault to a new remote vault."
          : "You don't have a remote vault yet.",
      )
      .addButton((b) => {
        b.setButtonText("Create").onClick(() => void this.create(null, () => void this.list()));
        if (entries.length === 0) b.setCta();
      });
  }

  private async entries(): Promise<Entry[]> {
    const { client } = this.host;
    const spaces = await listVaultSpaces(client);
    return Promise.all(
      spaces.map(async (space) => {
        const [meta, synced] = await Promise.all([
          readVaultMeta(client, space).catch((err: unknown) => {
            console.warn("[pds-sync] couldn't read vault", space, err);
            return "unreadable" as const;
          }),
          lastWritten(client, space).catch(() => null),
        ]);
        return { space, meta, synced };
      }),
    );
  }

  private row(el: HTMLElement, { space, meta, synced }: Entry, primary: boolean): void {
    const row = new Setting(el);
    if (meta === "unreadable") {
      row.setName("Unreadable vault").setDesc("This remote vault couldn't be read.");
      return;
    }
    if (meta === null) {
      row
        .setName("Unfinished vault")
        .setDesc("Its setup didn't finish.")
        .addButton((b) =>
          b.setButtonText("Set up").onClick(() => void this.create(space, () => void this.list())),
        );
      return;
    }
    const origin = originText(meta.createdOn, synced);
    if (meta.codec === "encrypting") {
      row
        .setName("Encrypted vault")
        .setDesc(lines("End-to-end encrypted. Unlock to see its name.", origin));
    } else {
      row.setName(meta.name || "Untitled vault").setDesc(lines("Not end-to-end encrypted", origin));
    }
    row.addButton((b) => {
      b.setButtonText("Connect").onClick(() => {
        if (meta.codec === "encrypting") this.unlock(space, meta, () => void this.list());
        else void this.connectPlain(space, meta.name, b);
      });
      if (primary) b.setCta();
    });
  }

  private async connectPlain(
    space: SpaceRef,
    name: string,
    button: ButtonComponent,
  ): Promise<void> {
    if (this.steps.busy) return;
    this.steps.busy = true;
    button.setDisabled(true).setButtonText("Connecting…");
    try {
      await this.finish({ space, codec: "plain", name, vaultKey: null });
    } catch (err) {
      new Notice(`Couldn't connect: ${errorMessage(err)}`);
      button.setDisabled(false).setButtonText("Connect");
    } finally {
      this.steps.busy = false;
    }
  }

  private async unlockCurrent(space: SpaceRef): Promise<void> {
    if (!this.host.client.isLoggedIn) {
      this.steps.page("Sign in again to unlock this vault.");
      return;
    }
    const el = this.steps.page(null);
    const live = this.steps.watch();
    const status = el.createDiv({ text: "Loading…", cls: "setting-item-description" });
    try {
      const meta = await readVaultMeta(this.host.client, space);
      if (!live()) return;
      if (meta?.codec === "encrypting") {
        this.unlock(space, meta, { label: "Disconnect", run: () => this.confirmDisconnect() });
        return;
      }
      status.setText("This remote vault isn't end-to-end encrypted or isn't set up.");
    } catch (err) {
      if (!live()) return;
      status.setText(`Couldn't load this remote vault: ${errorMessage(err)}`);
    }
    status.addClass("mod-warning");
  }

  private unlock(space: SpaceRef, meta: EncryptedMeta, back: StepBack, useRecovery = false): void {
    const el = this.steps.page(
      useRecovery
        ? "Enter this vault's recovery key, which you only need once per device."
        : "Enter this vault's encryption password, which you only need once per device.",
    );
    let secret = "";
    new Setting(el).setName(useRecovery ? "Recovery key" : "Encryption password").addText((t) => {
      t.inputEl.type = useRecovery ? "text" : "password";
      t.inputEl.autocapitalize = "off";
      t.inputEl.spellcheck = false;
      if (useRecovery) t.setPlaceholder("XXXX-XXXX-…");
      t.onChange((v) => (secret = v));
    });
    el.createDiv({ cls: "setting-item-description" })
      .createEl("a", {
        text: useRecovery ? "Use password instead" : "Use recovery key instead",
        href: "#",
      })
      .addEventListener("click", (e) => {
        e.preventDefault();
        if (!this.steps.busy) this.unlock(space, meta, back, !useRecovery);
      });
    this.steps.footer(el, back, "Unlock vault", async (button) => {
      const live = this.steps.watch();
      if (!secret)
        throw new Error(
          useRecovery ? "Enter your recovery key." : "Enter your encryption password.",
        );
      button.setButtonText("Unlocking…");
      const vaultKey = await unlockWith(meta.wraps, secret, useRecovery).catch(() => {
        throw new Error(
          useRecovery
            ? "That recovery key doesn't unlock this vault."
            : "That password doesn't unlock this vault.",
        );
      });
      const name = await openVaultName(vaultKey, space, meta.sealedName);
      await this.finish({ space, codec: "encrypting", name, vaultKey }, live);
    });
  }

  private async create(target: SpaceRef | null, back: StepBack): Promise<void> {
    const vault: NewVault = {
      target,
      plainOnly: false,
      name: this.app.vault.getName(),
      mode: "encrypting",
    };
    if (target) {
      const el = this.steps.page(null);
      const live = this.steps.watch();
      const status = el.createDiv({ text: "Loading…", cls: "setting-item-description" });
      try {
        vault.plainOnly = await spaceHasFiles(this.host.client, target);
      } catch (err) {
        if (!live()) return;
        status.setText(`Couldn't load this remote vault: ${errorMessage(err)}`);
        status.addClass("mod-warning");
        return;
      }
      if (!live()) return;
      if (vault.plainOnly) vault.mode = "plain";
    }
    this.nameStep(vault, back);
  }

  private nameStep(vault: NewVault, back: StepBack): void {
    const el = this.steps.page(
      vault.target
        ? "Finish setting up this remote vault."
        : "Create a remote vault in your account.",
    );
    new Setting(el)
      .setName("Vault name")
      .setDesc("Shown when you connect another device.")
      .addText((t) =>
        t.setValue(vault.name).onChange((v) => {
          vault.name = v;
        }),
      );
    this.steps.footer(el, back, "Continue", async () => {
      const name = vault.name.trim();
      if (!name) throw new Error("Enter a vault name.");
      vault.name = name;
      this.encryptionStep(vault, back);
    });
  }

  private encryptionStep(vault: NewVault, back: StepBack): void {
    const el = this.steps.page(null);
    const encrypting = vault.mode === "encrypting";
    const setting = new Setting(el).setName("End-to-end encryption").addDropdown((d) => {
      d.addOption("encrypting", "End-to-end (recommended)");
      d.addOption("plain", "Off");
      d.setValue(vault.mode).setDisabled(vault.plainOnly);
      d.onChange((v) => {
        vault.mode = v as CodecMode;
        this.encryptionStep(vault, back);
      });
    });
    if (encrypting) {
      setting.setDesc(
        "Only your devices can read this vault, and you'll choose an encryption password and get a recovery key.",
      );
    } else {
      setting.setDesc(PLAIN_WARNING);
      setting.descEl.addClass("mod-warning");
    }
    if (vault.plainOnly) {
      el.createDiv({
        text: "This remote vault already has unencrypted files, so it stays unencrypted.",
        cls: "setting-item-description",
      });
    }
    const toName = () => this.nameStep(vault, back);
    if (encrypting) {
      this.steps.footer(el, toName, "Continue", async () => this.password(vault, back));
      return;
    }
    this.steps.footer(el, toName, "Create vault", async (button) => {
      const live = this.steps.watch();
      button.setButtonText("Creating…");
      const space = vault.target ?? (await createVaultSpace(this.host.client));
      await writeVaultMeta(this.host.client, space, {
        codec: "plain",
        name: vault.name,
        wraps: [],
        createdOn: this.host.deviceName,
      });
      await this.finish({ space, codec: "plain", name: vault.name, vaultKey: null }, live);
    });
  }

  private password(vault: NewVault, back: StepBack): void {
    this.steps.passwordStep(
      "Choose an encryption password, which you'll enter once on each new device.",
      () => this.encryptionStep(vault, back),
      "Continue",
      async (password, button) => {
        button.setButtonText("Creating…");
        this.recovery(vault, await createVaultKey(password), back);
      },
    );
  }

  private recovery(vault: NewVault, key: CreatedKey, back: StepBack): void {
    this.steps.recoveryStep(
      "Save this recovery key somewhere safe, because it's the only way back in if you forget your password.",
      key.recoveryCode,
      () => this.password(vault, back),
      "Create vault",
      async (button) => {
        const live = this.steps.watch();
        button.setButtonText("Creating…");
        const space = vault.target ?? (await createVaultSpace(this.host.client));
        const sealedName = await sealVaultName(key.vaultKey, space, vault.name);
        await writeVaultMeta(this.host.client, space, {
          codec: "encrypting",
          sealedName,
          wraps: key.wraps,
          createdOn: this.host.deviceName,
        });
        await this.finish(
          { space, codec: "encrypting", name: vault.name, vaultKey: key.vaultKey },
          live,
        );
      },
    );
  }

  private async finish(connection: VaultConnection, live = this.steps.watch()): Promise<void> {
    await this.host.connectVault(connection);
    if (live()) this.steps.done();
  }
}

export class RemoteVaultPage extends SettingPage {
  private steps: Steps | null = null;

  constructor(
    private readonly app: App,
    private readonly host: RemoteVaultHost,
  ) {
    super();
    this.title = "Remote vault";
  }

  display(): void {
    this.steps?.clear();
    const steps = new Steps(this.containerEl, () => flow.home(), true);
    const flow = new RemoteVaultFlow(this.app, this.host, steps);
    this.steps = steps;
    flow.home();
  }

  hide(): void {
    this.steps?.clear();
    this.steps = null;
    super.hide();
  }
}

export class RemoteVaultModal extends StepModal {
  private readonly flow: RemoteVaultFlow;

  constructor(app: App, host: RemoteVaultHost) {
    super(app);
    this.flow = new RemoteVaultFlow(app, host, this.steps);
    this.setTitle(
      host.vaultLocked
        ? "Unlock vault"
        : host.connectedSpace
          ? "Remote vault"
          : "Choose remote vault",
    );
  }

  onOpen(): void {
    this.flow.home();
  }
}

function mostRecent(entries: Entry[]): Entry | null {
  let best: Entry | null = null;
  for (const entry of entries) {
    if (entry.meta === null || entry.meta === "unreadable") continue;
    if (!best || (entry.synced?.getTime() ?? 0) > (best.synced?.getTime() ?? 0)) best = entry;
  }
  return best;
}

function originText(createdOn: string | undefined, synced: Date | null): string | null {
  const ago = synced ? timeAgo(synced) : null;
  if (createdOn) return ago ? `Created on ${createdOn} · synced ${ago}` : `Created on ${createdOn}`;
  return ago ? `Synced ${ago}` : null;
}

function lines(first: string, second: string | null): DocumentFragment {
  return createFragment((f) => {
    f.appendText(first);
    if (!second) return;
    f.createEl("br");
    f.appendText(second);
  });
}

function unlockWith(wraps: KeyWrap[], secret: string, useRecovery: boolean): Promise<Uint8Array> {
  return useRecovery ? unlockWithRecovery(wraps, secret) : unlockWithPassphrase(wraps, secret);
}
