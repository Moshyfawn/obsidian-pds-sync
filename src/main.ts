import { toBase64Pad } from "@atcute/multibase";
import {
  debounce,
  Notice,
  Platform,
  Plugin,
  type ObsidianProtocolData,
  type SettingDefinitionItem,
  TFolder,
} from "obsidian";
import { AtpClient, SessionExpiredError, type SessionState, type SpaceRef } from "./atproto/client";
import { scopeFor } from "./atproto/scopes";
import { AutoSync, type SyncOutcome } from "./autoSync";
import {
  createSyncEngine,
  type SyncEngine,
  type SyncPorts,
  type SyncReason,
  type SyncStatus,
} from "./engine/engine";
import { isConflictCopy } from "./engine/merge";
import { IndexedDbIndexStore, vaultIndexName } from "./indexStore/indexedDb";
import { LegacyUpgrade } from "./migration/upgrade";
import { SpaceRemote, SpacesUnsupportedError, spaceOwner, vaultIdOf } from "./remote/space";
import { vaultKeySecretId, writeSecret } from "./secrets";
import { DEFAULT_SETTINGS, type PdsSyncSettings } from "./settings";
import { type EncryptionAction, openEncryption } from "./ui/encryption";
import { Publishing } from "./ui/publishing";
import { RemoteVaultModal, type VaultConnection } from "./ui/remoteVault";
import { PdsSyncSettingTab } from "./ui/settingsTab";
import { SignInModal } from "./ui/signIn";
import {
  initialStatus,
  type StatusState,
  type StatusView,
  type SyncHold,
  SyncStatusBar,
} from "./ui/statusBar";
import { excludedBy } from "./vault/rules";
import { ObsidianVault } from "./vault/obsidian";
import { VaultEncryption } from "./vaultEncryption";
import { errorMessage } from "./util/errors";

const PROTOCOL_ACTION = "pds-sync";
const DEVICE_NAME_KEY = "pds-sync-device-name";
const LAST_SYNCED_KEY = "pds-sync-last-synced";

interface VaultSync {
  space: SpaceRef;
  codec: PdsSyncSettings["vaultCodec"];
  engine: SyncEngine;
  index: IndexedDbIndexStore;
  ports: SyncPorts;
}

export type SyncStep = (ports: SyncPorts) => Promise<void>;
export type SettingsSection = () => SettingDefinitionItem[];

export default class PdsSyncPlugin extends Plugin {
  declare settings: PdsSyncSettings;
  client!: AtpClient;
  private vault!: ObsidianVault;
  publishing!: Publishing;
  hold: SyncHold | null = null;
  readonly status = initialStatus();
  private readonly statusListeners = new Set<() => void>();
  private sync: VaultSync | null = null;
  private reconnectNotice: Notice | null = null;
  private settingTab?: PdsSyncSettingTab;
  private statusBar?: SyncStatusBar;
  private autoSync!: AutoSync;
  private reportedTooLarge = "";
  private reportedUnreadable = "";
  private rescanEpoch = 0;
  private encryption!: VaultEncryption;
  private readonly syncSteps = new Set<SyncStep>();
  readonly settingsSections = new Set<SettingsSection>();
  private readonly authorizedListeners = new Set<() => void>();
  private readonly refreshConflictsSoon = debounce(() => void this.refreshConflicts(), 500, true);

  async onload(): Promise<void> {
    await this.loadSettings();
    await this.ensureInstallId();
    this.status.lastSynced = this.savedLastSynced();
    this.client = new AtpClient(this.storageName());
    this.register(this.client.onStateChange((state) => this.onSessionChange(state)));
    this.register(
      this.client.onRateLimit((until) => this.updateStatus({ rateLimitedUntil: until })),
    );
    this.encryption = new VaultEncryption({
      app: this.app,
      client: this.client,
      settings: () => this.settings,
      space: () => this.connectedSpace,
      saveSettings: () => this.saveSettings(),
      stopSync: () => this.stopSync(),
      startSync: () => this.startSync(),
      syncNow: () => void this.runSync("manual"),
    });
    this.addChild(new LegacyUpgrade(this));

    this.registerObsidianProtocolHandler(
      PROTOCOL_ACTION,
      (params) => void this.handleOAuthCallback(params),
    );

    this.vault = new ObsidianVault(this.app, () => this.settings.syncRules);
    this.refreshEngine();
    const allFiles = new ObsidianVault(this.app, () => ({
      mode: "vault",
      folders: [],
      excludes: [],
    }));
    this.publishing = new Publishing(this, this.vault, allFiles);
    this.publishing.load();

    await this.ensureLogin(true);

    this.addRibbonIcon("refresh-cw", "Sync vault now", () => void this.runSync("manual"));

    this.addCommand({
      id: "connect",
      name: "Sign in",
      callback: () => void this.connect(),
    });
    this.addCommand({
      id: "connect-vault",
      name: "Choose remote vault…",
      callback: () => this.openRemoteVault(),
    });
    this.addCommand({
      id: "sync-vault",
      name: "Sync now",
      callback: () => void this.runSync("manual"),
    });

    this.settingTab = new PdsSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.statusBar = new SyncStatusBar(this.addStatusBarItem(), {
      syncNow: () => void this.runSync("manual"),
      reconnect: () => void this.connect(),
      unlock: () => this.openRemoteVault(),
      open: (path) => void this.app.workspace.openLinkText(path, "", false),
    });
    this.setStatus(this.restingStatus());
    this.autoSync = new AutoSync(
      (reason) => this.runSync(reason, true),
      () => ({
        enabled: this.settings.autoSync,
        intervalMinutes: this.settings.syncIntervalMinutes,
      }),
      () => this.client.rateLimitedUntil?.getTime() ?? 0,
    );
    this.app.workspace.onLayoutReady(() => {
      this.register(
        this.vault.watch((change) => {
          this.autoSync.changed();
          if (change.type === "delete" || change.type === "rename") this.refreshConflictsSoon();
        }),
      );
      const doc = window.document;
      this.registerDomEvent(doc, "visibilitychange", () => {
        if (doc.visibilityState === "visible") this.autoSync.trigger("resume");
      });
      this.registerDomEvent(window, "online", () => this.autoSync.trigger("resume"));
      this.autoSync.start();
      void this.refreshConflicts();
    });
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        const synced =
          file instanceof TFolder
            ? file.path !== "/" && !excludedBy(this.settings.syncRules.excludes, file.path)
            : this.vault.syncs(file.path);
        if (!synced) return;
        menu.addItem((item) =>
          item
            .setTitle("Exclude from sync")
            .setIcon("cloud-off")
            .onClick(() => void this.excludeFromSync(file.path)),
        );
      }),
    );
  }

  onunload(): void {
    this.autoSync?.dispose();
    this.refreshConflictsSoon.cancel();
    this.reconnectNotice?.hide();
    this.publishing?.dispose();
    void this.sync?.engine.dispose();
    this.sync?.index.close();
    this.sync = null;
  }

  async onExternalSettingsChange(): Promise<void> {
    const rules = JSON.stringify(this.settings.syncRules);
    await this.loadSettings();
    this.refreshEngine();
    this.autoSync.reschedule();
    this.publishing.refresh();
    if (JSON.stringify(this.settings.syncRules) !== rules) await this.rulesChanged();
    this.settingTab?.update();
  }

  // localStorage and IndexedDB are shared by every vault on the device, so scope them per install, never by vault name.
  private storageName(): string {
    return `pds-sync-${this.settings.installId}`;
  }

  private async ensureInstallId(): Promise<void> {
    if (this.settings.installId) return;
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    this.settings.installId = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    await this.saveSettings();
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<PdsSyncSettings> | null;
    this.settings = { ...structuredClone(DEFAULT_SETTINGS), ...data };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async rulesChanged(): Promise<void> {
    this.rescanEpoch++;
    this.settings.rescanPending = true;
    await this.saveSettings();
    this.autoSync.changed();
  }

  private async excludeFromSync(path: string): Promise<void> {
    const { excludes } = this.settings.syncRules;
    if (!excludes.includes(path)) excludes.push(path);
    await this.rulesChanged();
    this.settingTab?.update();
    new Notice(`${path} won't sync from this device.`);
  }

  get connectedSpace(): SpaceRef | "" {
    const { vaultSpace, vaultCodec } = this.settings;
    return vaultCodec ? (vaultSpace as SpaceRef | "") : "";
  }

  get vaultLocked(): boolean {
    return this.connectedSpace !== "" && !this.sync;
  }

  private refreshEngine(force = false): void {
    const space = this.connectedSpace;
    if (!force && this.sync?.space === space && this.sync.codec === this.settings.vaultCodec)
      return;
    void this.sync?.engine.dispose();
    this.sync = null;
    this.reportedTooLarge = "";
    this.reportedUnreadable = "";
    if (!space) return;
    const codec = this.encryption.codecFor(space);
    if (!codec) return;
    const index = new IndexedDbIndexStore(
      vaultIndexName(vaultIdOf(space), this.settings.installId),
    );
    const ports = { vault: this.vault, remote: new SpaceRemote(this.client, space), index, codec };
    const engine = createSyncEngine(ports, { deviceName: () => this.deviceName });
    engine.onStatus((status) => this.onSyncStatus(status));
    this.sync = { space, codec: this.settings.vaultCodec, engine, index, ports };
  }

  openEncryption(action: EncryptionAction): void {
    openEncryption(this.app, this.encryption, action);
  }

  private async stopSync(): Promise<void> {
    this.rescanEpoch++;
    const old = this.sync;
    this.sync = null;
    await old?.engine.dispose();
    old?.index.close();
  }

  private startSync(): void {
    this.refreshEngine(true);
    this.setStatus(this.restingStatus());
    this.settingTab?.update();
  }

  openRemoteVault(): void {
    if (this.hold) return this.hold.run();
    if (!this.client.isLoggedIn) {
      new Notice("Sign in first, in Settings → PDS Sync.");
      return;
    }
    new RemoteVaultModal(this.app, this).open();
  }

  async connectVault({ space, codec, name, vaultKey }: VaultConnection): Promise<void> {
    if (vaultKey) writeSecret(this.app, vaultKeySecretId(vaultIdOf(space)), toBase64Pad(vaultKey));
    Object.assign(this.settings, { vaultSpace: space, vaultCodec: codec, vaultName: name });
    await this.saveSettings();
    this.refreshEngine(true);
    this.setStatus(this.restingStatus(), { lastSynced: this.savedLastSynced() });
    this.settingTab?.update();
    new Notice(`Connected to ${name}.`);
    void this.runSync("manual");
  }

  async disconnectVault(): Promise<void> {
    Object.assign(this.settings, { vaultSpace: "", vaultCodec: "", vaultName: "" });
    await this.saveSettings();
    this.refreshEngine();
    this.setStatus(this.restingStatus(), { lastSynced: null });
    this.settingTab?.update();
  }

  get deviceName(): string {
    return this.customDeviceName || this.defaultDeviceName;
  }

  get defaultDeviceName(): string {
    if (Platform.isIosApp) return Platform.isTablet ? "iPad" : "iPhone";
    if (Platform.isAndroidApp) return "Android";
    if (Platform.isMacOS) return "Mac";
    if (Platform.isWin) return "Windows";
    if (Platform.isLinux) return "Linux";
    return "device";
  }

  get customDeviceName(): string {
    const name: unknown = this.app.loadLocalStorage(DEVICE_NAME_KEY);
    return typeof name === "string" ? name : "";
  }

  // Kept out of data.json, which other sync tools may copy to every device.
  set customDeviceName(name: string) {
    this.app.saveLocalStorage(DEVICE_NAME_KEY, name.trim() || null);
  }

  private savedLastSynced(): Date | null {
    const saved = this.app.loadLocalStorage(LAST_SYNCED_KEY) as {
      space?: unknown;
      at?: unknown;
    } | null;
    const space = this.connectedSpace;
    return space && saved?.space === space && typeof saved.at === "number"
      ? new Date(saved.at)
      : null;
  }

  private saveLastSynced(at: Date): void {
    this.app.saveLocalStorage(LAST_SYNCED_KEY, { space: this.connectedSpace, at: at.getTime() });
  }

  get syncPorts(): SyncPorts | null {
    return this.sync?.ports ?? null;
  }

  addSyncStep(step: SyncStep): () => void {
    this.syncSteps.add(step);
    return () => this.syncSteps.delete(step);
  }

  addSettingsSection(section: SettingsSection): () => void {
    this.settingsSections.add(section);
    this.settingTab?.update();
    return () => {
      this.settingsSections.delete(section);
      this.settingTab?.update();
    };
  }

  refreshSettings(): void {
    this.settingTab?.update();
  }

  onAuthorized(listener: () => void): () => void {
    this.authorizedListeners.add(listener);
    return () => this.authorizedListeners.delete(listener);
  }

  setHold(hold: SyncHold | null): void {
    this.hold = hold;
    this.setStatus(this.restingStatus());
    this.settingTab?.update();
  }

  private restingStatus(): StatusState {
    if (this.hold) return "held";
    if (!this.client.isLoggedIn) return "off";
    if (this.sync) return "idle";
    return this.vaultLocked ? "locked" : "off";
  }

  async ensureLogin(silent = false): Promise<boolean> {
    if (this.client.state === "signedOut" && this.settings.oauthDid) {
      try {
        await this.client.resume(this.settings.oauthDid);
      } catch (err) {
        console.warn("[pds-sync] OAuth resume failed:", err);
      }
    }
    if (this.client.isLoggedIn) return true;
    if (!silent && this.client.state === "signedOut") {
      new Notice("Sign in first, in Settings → PDS Sync.");
    }
    return false;
  }

  get accountHandle(): string | null {
    const handle = this.client.handle ?? this.settings.identifier.trim().replace(/^@/, "");
    return handle && !handle.startsWith("did:") ? handle : null;
  }

  async connect(publishing = this.settings.publishing, extraScopes: string[] = []): Promise<void> {
    const url = await this.signInUrl(publishing, extraScopes);
    if (!url) return;
    if (Platform.isMobile) {
      new SignInModal(this.app, url).open();
    } else {
      window.open(url, "_external");
      new Notice("Continue in your browser to sign in…");
    }
  }

  async signInUrl(
    publishing = this.settings.publishing,
    extraScopes: string[] = [],
  ): Promise<string | null> {
    const identifier =
      this.settings.identifier.trim() ||
      this.client.handle ||
      this.client.did ||
      this.settings.oauthDid;
    if (!identifier) {
      new Notice("Enter your handle in Settings → PDS Sync first.");
      return null;
    }
    try {
      const url = await this.client.authorize(
        identifier,
        [scopeFor({ publishing }), ...extraScopes].join(" "),
      );
      return url.toString();
    } catch (err) {
      new Notice(`Sign-in failed: ${errorMessage(err)}`);
      return null;
    }
  }

  async signOut(): Promise<void> {
    await this.client.signOut();
    this.settings.oauthDid = "";
    await this.saveSettings();
  }

  private async handleOAuthCallback(params: ObsidianProtocolData): Promise<void> {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (k !== "action" && typeof v === "string") search.set(k, v);
    }
    if (!search.has("code") && !search.has("error")) return;
    try {
      const outcome = await this.client.finishAuthorization(search);
      if (outcome.status === "cancelled") {
        new Notice("Sign-in cancelled.");
        return;
      }
      const { did } = outcome;
      const previous = this.settings.oauthDid;
      this.settings.oauthDid = did;
      await this.saveSettings();
      const handle = this.accountHandle;
      if (previous && previous !== did) {
        console.warn("[pds-sync] signed in as", did, "but this vault was synced under", previous);
        await this.disconnectVault();
        new Notice(
          `Signed in ${handle ? `as @${handle}, a different account,` : "to a different account,"} so choose a remote vault in Settings → PDS Sync.`,
          10_000,
        );
      } else {
        new Notice(handle ? `Signed in as @${handle}.` : "Signed in.");
      }
      this.publishing.refresh();
      this.settingTab?.update();
      for (const listener of this.authorizedListeners) listener();
    } catch (err) {
      new Notice(`Sign-in failed: ${errorMessage(err)}`);
    }
  }

  private onSessionChange(state: SessionState): void {
    this.setStatus(this.restingStatus());
    this.settingTab?.update();
    if (state === "signedIn") this.autoSync?.trigger("resume");
    if (state !== "expired") {
      this.reconnectNotice?.hide();
      this.reconnectNotice = null;
      return;
    }
    if (this.reconnectNotice) return;
    const handle = this.accountHandle;
    this.reconnectNotice = new Notice(
      `PDS Sync: signed out${handle ? ` of @${handle}` : ""}. Your changes are kept. Sign in again in Settings → PDS Sync.`,
      0,
    );
  }

  async runSync(reason: SyncReason, quiet = false): Promise<SyncOutcome> {
    if (this.hold) {
      const action = this.hold.action.charAt(0).toLowerCase() + this.hold.action.slice(1);
      if (!quiet) new Notice(`Sync is paused until you ${action} in Settings → PDS Sync.`);
      return "paused";
    }
    if (!(await this.ensureLogin(quiet))) {
      this.setStatus(this.restingStatus());
      return "paused";
    }
    try {
      await this.encryption.follow();
    } catch (err) {
      this.onSyncStatus({ state: "error", reason, error: err });
      return this.syncFailed(err, quiet);
    }
    const { sync } = this;
    if (!sync) {
      this.setStatus(this.restingStatus());
      if (!quiet)
        new Notice(
          this.vaultLocked
            ? "Unlock this vault in Settings → PDS Sync."
            : "Choose a remote vault in Settings → PDS Sync.",
        );
      return "paused";
    }
    if (spaceOwner(sync.space) !== this.client.did) {
      this.setStatus("error");
      if (!quiet) new Notice("Choose a remote vault for this account in Settings → PDS Sync.");
      return "paused";
    }
    const rescan = this.settings.rescanPending;
    const epoch = this.rescanEpoch;
    try {
      await sync.engine.run(rescan ? "rescan" : reason);
      for (const step of this.syncSteps) await step(sync.ports);
      if (rescan && epoch === this.rescanEpoch) {
        this.settings.rescanPending = false;
        await this.saveSettings();
      }
      if (!quiet) new Notice("Synced.");
      return "synced";
    } catch (err) {
      return this.syncFailed(err, quiet);
    }
  }

  private syncFailed(err: unknown, quiet: boolean): SyncOutcome {
    if (err instanceof SessionExpiredError) return "paused";
    if (err instanceof SpacesUnsupportedError) {
      if (!quiet) new Notice(err.message, 10_000);
      return "paused";
    }
    console.error("[pds-sync] sync failed:", err);
    if (!quiet) new Notice(`Sync failed: ${errorMessage(err)}`);
    return "failed";
  }

  private onSyncStatus(status: SyncStatus): void {
    if (status.state === "syncing") {
      const { done, total } = status;
      return this.setStatus("syncing", { progress: { done, total } });
    }
    if (status.state === "error") {
      const { error } = status;
      return this.setStatus(
        error instanceof SessionExpiredError
          ? "reconnect"
          : error instanceof SpacesUnsupportedError
            ? "unsupported"
            : "error",
        { progress: null, error: errorMessage(error) },
      );
    }
    const lastSynced = new Date();
    this.saveLastSynced(lastSynced);
    this.setStatus("idle", {
      progress: null,
      lastSynced,
      tooLarge: status.tooLarge,
      unreadable: status.unreadable,
      error: "",
    });
    void this.refreshConflicts();
    this.encryption.synced(status.otherMode);
    const tooLarge = status.tooLarge.join("\n");
    if (tooLarge && tooLarge !== this.reportedTooLarge) {
      const [first, ...rest] = status.tooLarge;
      new Notice(
        rest.length === 0
          ? `PDS Sync: ${first} is too large to sync.`
          : `PDS Sync: ${status.tooLarge.length} files are too large to sync and are listed in Settings → PDS Sync → Sync issues.`,
        10_000,
      );
    }
    this.reportedTooLarge = tooLarge;
    const unreadable = JSON.stringify(status.unreadable);
    if (status.unreadable.length > 0 && unreadable !== this.reportedUnreadable)
      console.warn("[pds-sync] couldn't read these records:", status.unreadable);
    this.reportedUnreadable = unreadable;
  }

  private setStatus(state: StatusState, details: Partial<StatusView> = {}): void {
    if (this.hold) state = "held";
    else if (this.client.state === "expired") state = "reconnect";
    this.updateStatus({ ...details, state, hold: this.hold });
  }

  private updateStatus(patch: Partial<StatusView>): void {
    Object.assign(this.status, patch);
    this.statusBar?.update(this.status);
    for (const listener of this.statusListeners) listener();
  }

  onStatusChange(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private async refreshConflicts(): Promise<void> {
    const files = await this.vault.list();
    this.updateStatus({ conflicts: files.map((f) => f.path).filter(isConflictCopy) });
  }

  applyAutoSyncTiming(): void {
    this.autoSync.reschedule();
  }
}
