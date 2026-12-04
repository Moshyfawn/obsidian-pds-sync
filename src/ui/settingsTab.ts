import {
  type App,
  ButtonComponent,
  debounce,
  FuzzySuggestModal,
  PluginSettingTab,
  type Setting,
  type SettingDefinitionGroup,
  type SettingDefinitionItem,
  type SettingGroupItem,
  type TAbstractFile,
} from "obsidian";
import type PdsSyncPlugin from "../main";
import type { EncryptionAction } from "./encryption";
import { encryptionLabel, RemoteVaultPage } from "./remoteVault";
import { issueCount, type StatusState, statusText } from "./status";
import type { SignInLink } from "./signIn";
import { SyncIssuesPage } from "./syncIssues";
import { excludedBy, type SyncMode } from "../vault/rules";

const RULE_KEYS = new Set(["syncRules.mode"]);
const TIMING_KEYS = new Set(["autoSync", "syncIntervalMinutes"]);
const INTERVAL = "syncIntervalMinutes";
const DEVICE_NAME = "deviceName";
const HELP_URL = "https://tangled.org/moshyfawn.dev/obsidian-pds-sync";

const SYNC_INTERVALS: Record<string, string> = {
  "1": "1 minute",
  "5": "5 minutes",
  "15": "15 minutes",
  "30": "30 minutes",
  "60": "1 hour",
};

const MODES: Record<SyncMode, string> = {
  vault: "All files",
  folders: "Only selected folders",
  property: "Only notes with atproto_sync turned on",
};

const SYNC_NOW_STATES = new Set<StatusState>(["idle", "syncing", "error"]);

export class PdsSyncSettingTab extends PluginSettingTab {
  icon = "refresh-cw";
  private readonly signIn: SignInLink;
  private readonly handleChanged = debounce(() => this.signIn.prefetch(), 800, true);
  private issues = 0;

  constructor(
    app: App,
    private readonly plugin: PdsSyncPlugin,
  ) {
    super(app, plugin);
    this.signIn = plugin.signInLink(() => plugin.signInRequest());
    plugin.register(plugin.onStatusChange(() => this.issuesChanged()));
  }

  private issuesChanged(): void {
    const issues = issueCount(this.plugin.status);
    if (issues === this.issues) return;
    this.issues = issues;
    this.update();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      ...this.banner(),
      this.general(),
      ...this.selectiveSync(),
      ...this.encryption(),
      ...this.publishing(),
      this.advanced(),
      ...[...this.plugin.settingsSections].flatMap((section) => section()),
    ];
  }

  hide(): void {
    this.handleChanged.cancel();
    this.signIn.stop();
    this.plugin.publishing.settingsHidden();
    super.hide();
  }

  getControlValue(key: string): unknown {
    if (key === INTERVAL) return String(this.plugin.settings.syncIntervalMinutes);
    if (key === DEVICE_NAME) return this.plugin.customDeviceName;
    return key
      .split(".")
      .reduce<unknown>(
        (value, part) => (value as Record<string, unknown> | undefined)?.[part],
        this.plugin.settings,
      );
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    if (key === DEVICE_NAME) {
      this.plugin.customDeviceName = String(value);
      return;
    }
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
    if (key === "identifier") this.handleChanged();
    this.refreshDomState();
  }

  private banner(): SettingDefinitionItem[] {
    const { hold } = this.plugin;
    if (!hold) return [];
    return [
      {
        type: "group",
        items: [
          {
            name: hold.label,
            desc: hold.message,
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

  private general(): SettingDefinitionGroup {
    return {
      type: "group",
      items: [...this.yourAccount(), this.remoteVault(), this.syncStatus(), this.syncIssues()],
    };
  }

  private yourAccount(): SettingGroupItem[] {
    const { client } = this.plugin;
    const account: SettingGroupItem = {
      name: "Your account",
      render: (setting) => this.renderAccount(setting),
    };
    if (client.state !== "signedOut") return [account];
    return [
      {
        name: "Handle",
        desc: "Your Bluesky or other Atmosphere handle.",
        visible: () => !this.signIn.pending,
        control: { type: "text", key: "identifier", placeholder: "alice.bsky.social" },
      },
      account,
    ];
  }

  private renderAccount(setting: Setting): void {
    const { plugin } = this;
    const { client } = plugin;
    const handle = plugin.accountHandle;
    if (client.state === "signedIn") {
      this.signIn.stop();
      const { accountUrl } = client;
      setting.setDesc(handle ? `Signed in as @${handle}` : "Signed in");
      if (accountUrl)
        setting.addButton((b) =>
          b
            .setButtonText("Manage")
            .onClick(() => setting.settingEl.win.open(accountUrl, "_external")),
        );
      setting.addButton((b) =>
        b.setButtonText("Sign out").onClick(async () => {
          await plugin.signOut();
          this.update();
        }),
      );
      return;
    }
    if (!this.signIn.pending)
      setting.setDesc(
        client.state === "expired"
          ? `Signed out${handle ? ` of @${handle}` : ""}. Your changes are kept until you sign in again.`
          : "Not signed in.",
      );
    this.signIn.button(setting, "Sign in", () => this.update());
  }

  private remoteVault(): SettingGroupItem {
    const { plugin } = this;
    const { settings } = plugin;
    return {
      type: "page",
      name: "Remote vault",
      desc: this.remoteVaultDesc(),
      visible: () => plugin.client.state !== "signedOut" && !plugin.hold,
      displayValue: () => (plugin.connectedSpace ? settings.vaultName : "Not connected"),
      status: () => (plugin.vaultLocked ? "warning" : null),
      page: () => new RemoteVaultPage(this.app, plugin),
    };
  }

  private remoteVaultDesc(): string {
    const { plugin } = this;
    if (!plugin.connectedSpace) return "Choose the remote vault this vault syncs with.";
    if (plugin.vaultLocked) return "Locked on this device";
    return encryptionLabel(plugin.settings.vaultCodec);
  }

  private syncStatus(): SettingGroupItem {
    const { plugin } = this;
    return {
      name: "Sync status",
      visible: () => plugin.client.state !== "signedOut" && plugin.connectedSpace !== "",
      render: (setting) => {
        const syncNow = new ButtonComponent(setting.controlEl)
          .setButtonText("Sync now")
          .onClick(() => void plugin.runSync("manual"));
        const refresh = () => {
          const { state } = plugin.status;
          setting.setDesc(statusText(plugin.status));
          syncNow.buttonEl.toggle(SYNC_NOW_STATES.has(state));
          syncNow.setDisabled(state === "syncing");
        };
        refresh();
        const unsubscribe = plugin.onStatusChange(refresh);
        const timer = window.setInterval(refresh, 60_000);
        return () => {
          unsubscribe();
          window.clearInterval(timer);
        };
      },
    };
  }

  private syncIssues(): SettingGroupItem {
    const { plugin } = this;
    return {
      type: "page",
      name: "Sync issues",
      visible: () => issueCount(plugin.status) > 0,
      displayValue: () => issueCount(plugin.status).toLocaleString(),
      status: "warning",
      page: () => new SyncIssuesPage(this.app, plugin),
    };
  }

  private selectiveSync(): SettingDefinitionItem[] {
    return [
      {
        type: "group",
        heading: "Selective sync",
        items: [
          {
            name: "Files to sync",
            desc: `Your settings folder (${this.app.vault.configDir}) never syncs.`,
            control: { type: "dropdown", key: "syncRules.mode", options: MODES },
          },
        ],
      },
      this.includedFolders(),
      this.excludedFiles(),
    ];
  }

  private includedFolders(): SettingDefinitionItem {
    const rules = () => this.plugin.settings.syncRules;
    return {
      type: "list",
      heading: "Included folders",
      visible: () => rules().mode === "folders",
      emptyState: "Nothing syncs until you add a folder.",
      items: rules().folders.map((folder) => ({ name: folder })),
      onDelete: (index) => void this.editRules(() => rules().folders.splice(index, 1)),
      addItem: {
        name: "Add folder",
        action: () =>
          new PathPicker(
            this.app,
            "Choose a folder to sync",
            () =>
              this.app.vault.getAllFolders(false).filter((f) => !rules().folders.includes(f.path)),
            (folder) => this.editRules(() => rules().folders.push(folder.path)),
          ).open(),
      },
    };
  }

  private excludedFiles(): SettingDefinitionItem {
    const rules = () => this.plugin.settings.syncRules;
    const { configDir } = this.app.vault;
    return {
      type: "list",
      heading: "Excluded files",
      emptyState: "Files and folders that don't sync from this device.",
      items: rules().excludes.map((entry) => ({ name: entry })),
      onDelete: (index) => void this.editRules(() => rules().excludes.splice(index, 1)),
      addItem: {
        name: "Add file or folder",
        action: () =>
          new PathPicker(
            this.app,
            "Choose a file or folder to exclude",
            () =>
              this.app.vault
                .getAllLoadedFiles()
                .filter(
                  (file) =>
                    file.parent !== null &&
                    file.path !== configDir &&
                    !file.path.startsWith(`${configDir}/`) &&
                    !excludedBy(rules().excludes, file.path),
                ),
            (file) => this.editRules(() => rules().excludes.push(file.path)),
          ).open(),
      },
    };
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
            name: "End-to-end encryption",
            render: (setting) => this.renderEndToEnd(setting),
          },
          {
            name: "Encryption password",
            desc: "Used to unlock this vault on a new device.",
            visible: encrypted,
            render: (setting) => button(setting, "Change", "password"),
          },
          {
            name: "Recovery key",
            desc: "Unlocks this vault if you forget the password.",
            visible: encrypted,
            render: (setting) => button(setting, "Create new", "recovery"),
          },
        ],
      },
    ];
  }

  private renderEndToEnd(setting: Setting): void {
    const on = this.plugin.settings.vaultCodec === "encrypting";
    setting
      .setDesc(
        on
          ? "On. Only your devices can read this vault."
          : "Off. Your hosting provider can read this vault.",
      )
      .addButton((b) => {
        b.setButtonText(on ? "Turn off" : "Turn on").onClick(() =>
          this.plugin.openEncryption(on ? "turnOff" : "turnOn"),
        );
        if (on) b.setDestructive();
        else b.setCta();
      });
  }

  private publishing(): SettingDefinitionItem[] {
    return this.plugin.publishing.settingDefinitions(() => this.update());
  }

  private advanced(): SettingDefinitionGroup {
    return {
      type: "group",
      heading: "Advanced",
      items: [
        {
          name: "Device name",
          desc: "Used in the names of conflicted copies made on this device.",
          control: { type: "text", key: DEVICE_NAME, placeholder: this.plugin.defaultDeviceName },
        },
        {
          name: "Auto-sync",
          desc: "Sync when you open Obsidian, return to it, and shortly after you edit.",
          control: { type: "toggle", key: "autoSync" },
        },
        {
          name: "Sync interval",
          desc: "How often to check for changes from your other devices.",
          visible: () => this.plugin.settings.autoSync,
          control: { type: "dropdown", key: INTERVAL, options: SYNC_INTERVALS },
        },
        {
          name: "Help",
          desc: "Documentation and issue tracker.",
          render: (setting) => {
            setting.addButton((b) =>
              b
                .setButtonText("Open")
                .onClick(() => setting.settingEl.win.open(HELP_URL, "_external")),
            );
          },
        },
      ],
    };
  }
}

function stored(key: string, value: unknown): unknown {
  if (key === INTERVAL) return Number(value);
  return typeof value === "string" ? value.trim() : value;
}

class PathPicker<T extends TAbstractFile> extends FuzzySuggestModal<T> {
  constructor(
    app: App,
    placeholder: string,
    private readonly items: () => T[],
    private readonly pick: (file: T) => Promise<void>,
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getItems(): T[] {
    return this.items();
  }

  getItemText(file: T): string {
    return file.path;
  }

  onChooseItem(file: T): void {
    void this.pick(file);
  }
}
