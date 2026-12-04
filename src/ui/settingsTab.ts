import {
  type App,
  FuzzySuggestModal,
  PluginSettingTab,
  type Setting,
  type SettingDefinitionItem,
  type TFolder,
} from "obsidian";
import type PdsSyncPlugin from "../main";
import { vaultIdOf } from "../remote/space";
import type { EncryptionAction } from "./encryption";
import type { SyncMode } from "../vault/rules";

const RULE_KEYS = new Set(["syncRules.mode", "syncRules.excludes"]);
const TIMING_KEYS = new Set(["autoSync", "syncIntervalMinutes"]);
const EXCLUDES = "syncRules.excludes";
const INTERVAL = "syncIntervalMinutes";

const SYNC_INTERVALS = Object.fromEntries(
  [1, 5, 15, 30, 60].map((minutes) => [String(minutes), `${minutes} min`]),
);

const MODES: Record<SyncMode, string> = {
  vault: "Whole vault",
  folders: "Only chosen folders",
  property: "Only notes with atproto_sync: true",
};

export class PdsSyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: PdsSyncPlugin,
  ) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      ...this.held(),
      ...[...this.plugin.settingsSections].flatMap((section) => section()),
      ...this.account(),
      ...this.vaultSpace(),
      ...this.whatToSync(),
      ...this.encryption(),
      ...this.publishing(),
      ...this.advanced(),
    ];
  }

  getControlValue(key: string): unknown {
    if (key === EXCLUDES) return this.plugin.settings.syncRules.excludes.join("\n");
    if (key === INTERVAL) return String(this.plugin.settings.syncIntervalMinutes);
    return key
      .split(".")
      .reduce<unknown>(
        (value, part) => (value as Record<string, unknown> | undefined)?.[part],
        this.plugin.settings,
      );
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const parts = key.split(".");
    const last = parts.pop() ?? key;
    const target = parts.reduce(
      (obj, part) => obj[part] as Record<string, unknown>,
      this.plugin.settings as unknown as Record<string, unknown>,
    );
    target[last] = stored(key, value);
    if (RULE_KEYS.has(key)) await this.plugin.rulesChanged();
    else await this.plugin.saveSettings();
    if (TIMING_KEYS.has(key)) this.plugin.applyAutoSyncTiming();
    this.refreshDomState();
  }

  private held(): SettingDefinitionItem[] {
    const { hold } = this.plugin;
    if (!hold) return [];
    return [
      {
        type: "group",
        items: [
          {
            name: hold.message,
            render: (setting) => {
              setting.addButton((b) =>
                b
                  .setButtonText(hold.action)
                  .setCta()
                  .onClick(() => hold.run()),
              );
            },
          },
        ],
      },
    ];
  }

  private account(): SettingDefinitionItem[] {
    const { client } = this.plugin;
    return [
      {
        type: "group",
        heading: "Account",
        items: [
          {
            name: "Handle",
            desc: "Your atproto handle or DID.",
            visible: () => client.state !== "signedIn",
            control: { type: "text", key: "identifier", placeholder: "you.bsky.social" },
          },
          { name: "Account", render: (setting) => this.renderAccount(setting) },
        ],
      },
    ];
  }

  private renderAccount(setting: Setting): void {
    const { client } = this.plugin;
    const account = client.handle ?? client.did;
    if (client.state === "signedIn") {
      setting.setDesc(`Signed in as ${account}.`).addButton((b) =>
        b.setButtonText("Sign out").onClick(async () => {
          await this.plugin.signOut();
          this.update();
        }),
      );
      return;
    }
    setting
      .setDesc(
        client.state === "expired"
          ? `Session for ${account} expired. Sync is paused until you reconnect.`
          : "Not signed in. Sign-in opens your browser.",
      )
      .addButton((b) =>
        b
          .setButtonText(client.state === "expired" ? "Reconnect" : "Sign in")
          .setCta()
          .onClick(() => void this.plugin.connect()),
      );
  }

  private vaultSpace(): SettingDefinitionItem[] {
    return [
      {
        type: "group",
        heading: "Vault space",
        items: [{ name: "Vault", render: (setting) => this.renderVaultSpace(setting) }],
      },
    ];
  }

  private renderVaultSpace(setting: Setting): void {
    const { client, settings } = this.plugin;
    if (!client.isLoggedIn) {
      setting.setDesc("Sign in to connect this vault.");
      return;
    }
    const space = this.plugin.connectedSpace;
    if (!space) {
      setting.setDesc("Connect to an existing vault, or create one.").addButton((b) =>
        b
          .setButtonText("Connect…")
          .setCta()
          .onClick(() => this.plugin.openConnectVault()),
      );
      return;
    }
    const encryption = settings.vaultCodec === "encrypting" ? "Encrypted" : "Not encrypted";
    if (this.plugin.vaultLocked) {
      setting
        .setDesc(
          `${settings.vaultName} · ${encryption} · enter the passphrase or recovery key to sync on this device.`,
        )
        .addButton((b) =>
          b
            .setButtonText("Unlock…")
            .setCta()
            .onClick(() => this.plugin.openConnectVault()),
        );
      return;
    }
    setting
      .setDesc(`${settings.vaultName} · ${encryption} · ${vaultIdOf(space)}`)
      .addButton((b) => b.setButtonText("Switch…").onClick(() => this.plugin.openConnectVault()));
  }

  private whatToSync(): SettingDefinitionItem[] {
    const rules = () => this.plugin.settings.syncRules;
    return [
      {
        type: "group",
        heading: "What to sync",
        items: [
          {
            name: "Sync",
            desc: `Notes, canvases, bases and attachments all sync. ${this.app.vault.configDir}/ never does.`,
            control: { type: "dropdown", key: "syncRules.mode", options: MODES },
          },
        ],
      },
      {
        type: "list",
        heading: "Folders",
        visible: () => rules().mode === "folders",
        emptyState: "Add a folder, or nothing syncs.",
        items: rules().folders.map((folder) => ({ name: folder })),
        onDelete: (index) => void this.editRules(() => rules().folders.splice(index, 1)),
        addItem: {
          name: "Add folder",
          action: () =>
            new FolderPicker(this.app, rules().folders, (folder) =>
              this.editRules(() => rules().folders.push(folder.path)),
            ).open(),
        },
      },
      {
        type: "group",
        items: [
          {
            name: "Exclude",
            desc: "One per line: a file or folder path, or a pattern like *.tmp. Excluded files stay as they are on your other devices.",
            control: { type: "textarea", key: EXCLUDES, placeholder: "Templates/\n*.tmp" },
          },
        ],
      },
    ];
  }

  private async editRules(edit: () => void): Promise<void> {
    edit();
    await this.plugin.rulesChanged();
    this.update();
  }

  private encryption(): SettingDefinitionItem[] {
    const { plugin } = this;
    const encrypted = () => plugin.settings.vaultCodec === "encrypting";
    const button = (setting: Setting, text: string, action: EncryptionAction) => {
      setting.addButton((b) => b.setButtonText(text).onClick(() => plugin.openEncryption(action)));
    };
    return [
      {
        type: "group",
        heading: "Encryption",
        visible: () =>
          plugin.client.isLoggedIn && plugin.connectedSpace !== "" && !plugin.vaultLocked,
        items: [
          {
            name: "Change passphrase",
            desc: "Sets the passphrase new devices unlock with. Nothing is re-uploaded.",
            visible: encrypted,
            render: (setting) => button(setting, "Change…", "passphrase"),
          },
          {
            name: "Recovery key",
            desc: "Issue a new recovery key. The old one stops working.",
            visible: encrypted,
            render: (setting) => button(setting, "Re-issue…", "recovery"),
          },
          { name: "Change encryption", render: (setting) => this.renderChangeEncryption(setting) },
        ],
      },
    ];
  }

  private renderChangeEncryption(setting: Setting): void {
    const on = this.plugin.settings.vaultCodec === "encrypting";
    setting
      .setDesc(
        on
          ? "On: your PDS host can't read this vault. Turning it off re-uploads every file unencrypted."
          : "Off: your PDS host can read this vault. Turning it on re-uploads every file encrypted.",
      )
      .addButton((b) => {
        b.setButtonText(on ? "Turn off…" : "Turn on…").onClick(() =>
          this.plugin.openEncryption(on ? "turnOff" : "turnOn"),
        );
        if (on) b.setDestructive();
        else b.setCta();
      });
  }

  private publishing(): SettingDefinitionItem[] {
    return this.plugin.publishing.settingDefinitions(() => this.update());
  }

  private advanced(): SettingDefinitionItem[] {
    return [
      {
        type: "group",
        heading: "Advanced",
        items: [
          {
            name: "Auto-sync",
            desc: "Sync on open, on resume, on an interval and shortly after edits.",
            control: { type: "toggle", key: "autoSync" },
          },
          {
            name: "Interval",
            desc: "How often to check for changes from other devices.",
            visible: () => this.plugin.settings.autoSync,
            control: { type: "dropdown", key: INTERVAL, options: SYNC_INTERVALS },
          },
          {
            name: "Help & feedback",
            desc: "Documentation, issues and source.",
            render: (setting) => {
              setting.addButton((b) =>
                b
                  .setButtonText("Open repository")
                  .onClick(() =>
                    window.open("https://tangled.org/moshyfawn.dev/obsidian-pds-sync", "_external"),
                  ),
              );
            },
          },
        ],
      },
    ];
  }
}

function stored(key: string, value: unknown): unknown {
  if (key === EXCLUDES)
    return String(value)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  if (key === INTERVAL) return Number(value);
  return typeof value === "string" ? value.trim() : value;
}

class FolderPicker extends FuzzySuggestModal<TFolder> {
  constructor(
    app: App,
    private readonly chosen: string[],
    private readonly pick: (folder: TFolder) => Promise<void>,
  ) {
    super(app);
    this.setPlaceholder("Choose a folder to sync");
  }

  getItems(): TFolder[] {
    return this.app.vault
      .getAllFolders(false)
      .filter((folder) => !this.chosen.includes(folder.path));
  }

  getItemText(folder: TFolder): string {
    return folder.path;
  }

  onChooseItem(folder: TFolder): void {
    void this.pick(folder);
  }
}
