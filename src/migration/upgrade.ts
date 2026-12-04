import { toBase64Pad } from "@atcute/multibase";
import {
  type App,
  Component,
  Notice,
  parseYaml,
  type SettingDefinitionItem,
  stringifyYaml,
} from "obsidian";
import type { SpaceRef } from "../atproto/client";
import { fromBase64 } from "../codec/aead";
import { EncryptingCodec } from "../codec/encrypting";
import { createVaultKey, unlockWithPassphrase } from "../codec/wraps";
import type { SyncPorts } from "../engine/engine";
import { IndexedDbIndexStore, vaultIndexName } from "../indexStore/indexedDb";
import type PdsSyncPlugin from "../main";
import { listPublications } from "../publisher/atproto";
import { IndexedDbPublishIndex } from "../publisher/indexedDb";
import { createVaultSpace, listVaultSpaces, SpaceRemote, vaultIdOf } from "../remote/space";
import { openVaultName, readVaultMeta, sealVaultName, writeVaultMeta } from "../remote/vaultMeta";
import { readSecret, vaultKeySecretId, writeSecret } from "../secrets";
import { LEGACY_NOTE_COLLECTION } from "../settings";
import { ObsidianVault } from "../vault/obsidian";
import { bridge, bridging, type FinishResult, finishMigration, QUIET_DAYS } from "./bridge";
import { deriveLegacyKey, importLegacyKey } from "./e2ee";
import { IndexedDbMigrationStore } from "./indexedDb";
import { AtprotoLegacySource } from "./legacyReader";
import {
  type MigrationPlan,
  type MigrationProgress,
  migrate,
  planMigration,
  rulesFor,
} from "./migrate";
import { scopedVault } from "./scoped";
import { type MigrationState, reached, type Scope } from "./store";
import { FinishMigrationModal, UpgradeWizard } from "./wizard";
import { errorMessage } from "../util/errors";

const PASSPHRASE_SECRET = "pds-sync-e2ee-passphrase";
const APP_PASSWORD_SECRET = "pds-sync-app-password";
export const LEGACY_DELETE_SCOPE = `repo:${LEGACY_NOTE_COLLECTION}?action=delete`;
const LEGACY_KEYS = [
  "privateCollection",
  "publicCollection",
  "authMode",
  "service",
  "oauthClientId",
  "oauthRedirectUri",
  "syncFolder",
  "publishFlagMigrated",
  "autoSyncOnChange",
  "autoSyncIntervalMinutes",
];
const HELPER_KEYS = [
  "publicationDescription",
  "publicationRkey",
  "publicationIconPath",
  "publicationShowInDiscover",
  "publicationThemeEnabled",
  "publicationTheme",
];

export type VaultChoice =
  | { kind: "existing"; space: SpaceRef; vaultKey: Uint8Array; legacyKey: Uint8Array }
  | {
      kind: "new";
      vaultKey: Uint8Array;
      wraps: Awaited<ReturnType<typeof createVaultKey>>["wraps"];
      recoveryCode: string;
      legacyKey: Uint8Array;
    };

interface LegacyData {
  syncFolder?: unknown;
  publishFlagMigrated?: unknown;
  e2eePassphrase?: unknown;
  appPassword?: unknown;
  pendingDeletions?: unknown;
  [key: string]: unknown;
}

export class LegacyUpgrade extends Component {
  private store: IndexedDbMigrationStore | null = null;
  private published: IndexedDbPublishIndex | null = null;
  private running: Promise<void> | null = null;
  private finishing: Promise<FinishResult> | null = null;
  private bridgeState: MigrationState | null = null;
  private quietNotice = false;

  constructor(private readonly plugin: PdsSyncPlugin) {
    super();
  }

  get app(): App {
    return this.plugin.app;
  }

  private get legacy(): LegacyData {
    return this.plugin.settings as unknown as LegacyData;
  }

  onload(): void {
    const { settings } = this.plugin;
    const legacy = "privateCollection" in this.legacy || "authMode" in this.legacy;
    if (!legacy || !(settings.identifier || settings.oauthDid)) return;
    this.store = new IndexedDbMigrationStore(`pds-sync-${settings.installId}-migration`);
    this.register(() => {
      this.store?.close();
      this.published?.close();
    });
    if (settings.vaultCodec) {
      this.app.workspace.onLayoutReady(() => void this.startBridge());
      return;
    }
    this.plugin.setHold({
      label: "upgrade needed",
      message:
        "PDS Sync 2.0 moves your private notes into a private atproto space. Sync is paused until you upgrade.",
      action: "Upgrade to 2.0",
      run: () => this.openWizard(),
    });
    this.register(
      this.plugin.client.onStateChange((state) => {
        if (state === "signedIn") void this.signedIn();
      }),
    );
    this.app.workspace.onLayoutReady(() => void this.resume());
  }

  private async resume(): Promise<void> {
    const state = await this.state();
    if (reached(state, "pushed")) {
      return this.complete().catch((err) =>
        console.error("[pds-sync] finishing the upgrade failed:", err),
      );
    }
    if (this.plugin.client.isLoggedIn) await this.signedIn();
    const body = createFragment((f) => {
      f.createDiv({
        text: "PDS Sync: upgrade needed. Sync is paused until you upgrade to 2.0. Nothing changes until you agree.",
      });
      f.createEl(
        "button",
        { text: state ? "Continue upgrade" : "Upgrade to 2.0", cls: "mod-cta" },
        (b) => b.addEventListener("click", () => this.openWizard()),
      );
    });
    new Notice(body, 15_000);
  }

  openWizard(): void {
    new UpgradeWizard(this.app, this).open();
  }

  state(): Promise<MigrationState | null> {
    return this.store?.state() ?? Promise.resolve(null);
  }

  get client() {
    return this.plugin.client;
  }

  get identifier(): string {
    return this.plugin.settings.identifier;
  }

  async signIn(identifier: string): Promise<void> {
    this.plugin.settings.identifier = identifier.trim();
    await this.plugin.saveSettings();
    await this.plugin.connect(this.plugin.settings.publicationUri !== "");
  }

  async signedIn(): Promise<void> {
    const did = this.client.did;
    if (!this.store || !did || (await this.store.state())) return;
    await this.store.setState({ phase: "signedIn", did, space: "", scope: null });
    const { settings } = this.plugin;
    const legacy = this.legacy;
    clearSecret(this.app, `${APP_PASSWORD_SECRET}:${this.app.vault.getName()}`);
    delete legacy.appPassword;
    const helper = HELPER_KEYS.some((key) => key in legacy);
    for (const key of HELPER_KEYS) delete legacy[key];
    if (settings.publicationUri) {
      try {
        const current = (await listPublications(this.client)).find(
          (p) => p.uri === settings.publicationUri || p.url === settings.publicationUri,
        );
        if (current) {
          Object.assign(settings, {
            publicationUri: current.uri,
            publicationName: current.name,
            publicationUrl: current.url,
            publicationLeaflet: current.leaflet,
          });
        }
      } catch (err) {
        console.warn("[pds-sync] couldn't look up the 1.1.x publication:", err);
      }
    }
    await this.plugin.saveSettings();
    if (helper && settings.publicationUri) {
      new Notice(
        "PDS Sync: the publication helper is gone, and nothing was deleted on your PDS. Edit your publication's name, icon and theme in Leaflet, pckt or Sequoia.",
        15_000,
      );
    }
  }

  storedPassphrase(): string {
    const vaultScoped = readSecret(this.app, `${PASSPHRASE_SECRET}:${this.app.vault.getName()}`);
    const shared = readSecret(this.app, PASSPHRASE_SECRET);
    const plaintext =
      typeof this.legacy.e2eePassphrase === "string" ? this.legacy.e2eePassphrase : "";
    return vaultScoped || shared || plaintext;
  }

  async unlock(passphrase: string): Promise<VaultChoice> {
    const did = this.client.did;
    if (!did) throw new Error("Sign in first.");
    const legacyKey = await deriveLegacyKey(passphrase, did);
    const listing = await new AtprotoLegacySource(
      this.client,
      await importLegacyKey(legacyKey),
    ).notes();
    if (listing.rkeys.size > 0 && listing.notes.length === 0) {
      throw new Error("That passphrase doesn't open your synced notes.");
    }
    for (const space of await listVaultSpaces(this.client)) {
      const meta = await readVaultMeta(this.client, space).catch(() => null);
      if (meta?.codec !== "encrypting") continue;
      const vaultKey = await unlockWithPassphrase(meta.wraps, passphrase).catch(() => null);
      if (vaultKey) return { kind: "existing", space, vaultKey, legacyKey };
    }
    return { kind: "new", ...(await createVaultKey(passphrase)), legacyKey };
  }

  async createSpace(choice: VaultChoice): Promise<void> {
    const did = this.client.did;
    if (!this.store || !did) throw new Error("Sign in first.");
    let space: SpaceRef;
    if (choice.kind === "existing") space = choice.space;
    else {
      space = await createVaultSpace(this.client);
      const sealedName = await sealVaultName(choice.vaultKey, space, this.app.vault.getName());
      await writeVaultMeta(this.client, space, {
        codec: "encrypting",
        sealedName,
        wraps: choice.wraps,
      });
    }
    const vaultId = vaultIdOf(space);
    writeSecret(this.app, vaultKeySecretId(vaultId), toBase64Pad(choice.vaultKey));
    writeSecret(this.app, legacyKeySecretId(vaultId), toBase64Pad(choice.legacyKey));
    clearSecret(this.app, `${PASSPHRASE_SECRET}:${this.app.vault.getName()}`);
    delete this.legacy.e2eePassphrase;
    await this.plugin.saveSettings();
    await this.store.setState({ phase: "spaceCreated", did, space, scope: null });
  }

  async plan(scope: Scope): Promise<MigrationPlan & { pending: number }> {
    const { legacy } = await this.ports();
    const plan = await planMigration(
      { files: this.files(), legacy, yaml: { parse: parseYaml, stringify: stringifyYaml } },
      this.options(),
      scope,
    );
    return { ...plan, pending: pendingDeletions(this.legacy.pendingDeletions).length };
  }

  start(scope: Scope | null, onProgress: (progress: MigrationProgress) => void): Promise<void> {
    this.running ??= this.run(scope, onProgress).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(
    scope: Scope | null,
    onProgress: (progress: MigrationProgress) => void,
  ): Promise<void> {
    const store = this.store;
    const state = await this.state();
    if (!store || !state) throw new Error("Sign in first.");
    if (!state.scope) {
      if (!scope) throw new Error("Choose what to sync first.");
      const { settings } = this.plugin;
      settings.syncRules = rulesFor(scope, this.options().syncFolder, settings.syncRules.excludes);
      await this.plugin.saveSettings();
      await store.setState({ ...state, scope });
    }
    const { legacy, space, vaultKey } = await this.ports();
    const vaultId = vaultIdOf(space);
    const index = new IndexedDbIndexStore(vaultIndexName(vaultId, this.plugin.settings.installId));
    const published = new IndexedDbPublishIndex(this.publishIndexName(state.did));
    const files = this.files();
    const scoped = new ObsidianVault(this.app, () => this.plugin.settings.syncRules);
    try {
      await migrate(
        {
          files,
          space: {
            vault: scopedVault(files, (path, data) => scoped.covers(path, data)),
            remote: new SpaceRemote(this.client, space),
            index,
            codec: new EncryptingCodec(vaultKey, vaultId),
          },
          legacy,
          store,
          published,
          yaml: { parse: parseYaml, stringify: stringifyYaml },
        },
        { ...this.options(), deviceName: this.plugin.deviceName, onProgress },
      );
    } finally {
      index.close();
      published.close();
    }
    await this.complete();
  }

  private async complete(): Promise<void> {
    const state = await this.state();
    if (!state || !reached(state, "pushed")) return;
    const space = state.space as SpaceRef;
    const vaultKey = this.key(vaultKeySecretId(vaultIdOf(space)));
    const meta = await readVaultMeta(this.client, space);
    if (meta?.codec !== "encrypting") throw new Error("Couldn't read the new vault space.");
    const name = await openVaultName(vaultKey, space, meta.sealedName);
    const { settings } = this.plugin;
    delete this.legacy.pendingDeletions;
    if (settings.publicationUri) settings.publishing = true;
    await this.plugin.saveSettings();
    this.plugin.setHold(null);
    await this.plugin.connectVault({ space, codec: "encrypting", name, vaultKey });
    this.plugin.publishing.refresh();
    await this.startBridge();
  }

  private async startBridge(): Promise<void> {
    if (this.bridgeState) return;
    const state = await this.state();
    if (reached(state, "deleted")) return this.cleanUp();
    if (!bridging(state)) return;
    this.bridgeState = state;
    this.register(this.plugin.addSyncStep((ports) => this.bridgeStep(ports)));
    this.register(this.plugin.addSettingsSection(() => this.bridgeSettings()));
    this.register(
      this.plugin.onAuthorized(() => {
        if (this.bridgeState?.finishRequested && grantsLegacyDelete(this.client.grantedScope))
          void this.finishWithNotice();
      }),
    );
    if (
      (state?.phase === "verified" || state?.finishRequested) &&
      grantsLegacyDelete(this.client.grantedScope)
    )
      void this.finishWithNotice();
  }

  private async bridgeStep(ports: SyncPorts): Promise<void> {
    if (this.finishing || !bridging(this.bridgeState)) return;
    let quiet: boolean;
    try {
      ({ quiet } = await bridge(await this.bridgePorts(ports), this.bridgeOptions()));
    } catch (err) {
      console.warn("[pds-sync] bringing in 1.1.x edits failed:", err);
      return;
    }
    const before = this.bridgeState?.quietSince;
    this.bridgeState = await this.state();
    if (this.bridgeState?.quietSince !== before) this.plugin.refreshSettings();
    if (!quiet) return;
    if (!(await this.needsDeleteGrant().catch(() => true))) {
      void this.finishWithNotice();
    } else if (!this.quietNotice) {
      this.quietNotice = true;
      const body = createFragment((f) => {
        f.createDiv({
          text: `PDS Sync: no device has written to your 1.1.x records for ${QUIET_DAYS} days. Finish the migration to delete them from your public repo.`,
        });
        f.createEl("button", { text: "Finish migration", cls: "mod-cta" }, (b) =>
          b.addEventListener("click", () => this.openFinish()),
        );
      });
      new Notice(body, 0);
    }
  }

  openFinish(): void {
    new FinishMigrationModal(this.app, this).open();
  }

  async requestFinish(): Promise<FinishResult | null> {
    if (!(await this.needsDeleteGrant())) return this.finish();
    const state = await this.state();
    if (!this.store || !state) throw new Error("Nothing to finish.");
    this.bridgeState = { ...state, finishRequested: true };
    await this.store.setState(this.bridgeState);
    await this.plugin.connect(this.plugin.settings.publishing, [LEGACY_DELETE_SCOPE]);
    return null;
  }

  private async needsDeleteGrant(): Promise<boolean> {
    if (grantsLegacyDelete(this.client.grantedScope)) return false;
    return (await (await this.legacySource()).notes()).notes.length > 0;
  }

  private async finishWithNotice(): Promise<void> {
    try {
      new Notice(`PDS Sync: ${describeFinish(await this.finish())}`, 15_000);
    } catch (err) {
      new Notice(`PDS Sync: finishing the migration failed - ${errorMessage(err)}`, 10_000);
    }
  }

  finish(): Promise<FinishResult> {
    this.finishing ??= this.runFinish().finally(() => {
      this.finishing = null;
    });
    return this.finishing;
  }

  private async runFinish(): Promise<FinishResult> {
    const ports = this.plugin.syncPorts;
    if (!ports) throw new Error("Unlock this vault first.");
    const result = await finishMigration(
      {
        ...(await this.bridgePorts(ports)),
        sync: async () => {
          if ((await this.plugin.runSync("manual", true)) !== "synced") {
            throw new Error("your vault couldn't sync. Check the status bar, then try again");
          }
        },
      },
      this.bridgeOptions(),
    );
    this.bridgeState = await this.state();
    if (reached(this.bridgeState, "deleted")) await this.cleanUp();
    this.plugin.refreshSettings();
    return result;
  }

  private async cleanUp(): Promise<void> {
    const state = await this.state();
    if (state?.space) clearSecret(this.app, legacyKeySecretId(vaultIdOf(state.space as SpaceRef)));
    for (const key of LEGACY_KEYS) delete this.legacy[key];
    await this.plugin.saveSettings();
  }

  private bridgeSettings(): SettingDefinitionItem[] {
    const state = this.bridgeState;
    if (!bridging(state)) return [];
    const since = state?.quietSince ? new Date(state.quietSince).toLocaleDateString() : null;
    return [
      {
        type: "group",
        heading: "Upgrade from 1.1.x",
        items: [
          {
            name: "Devices still on 1.1.x",
            desc: `Edits from devices still on 1.1.x are copied into your vault space until your old records are deleted: after ${QUIET_DAYS} days without 1.1.x edits${
              since ? ` (quiet since ${since})` : ""
            }, or now with Finish migration. Each record is deleted only once its note is checked in your vault space.`,
            render: (setting) => {
              setting.addButton((b) =>
                b.setButtonText("Finish migration…").onClick(() => this.openFinish()),
              );
            },
          },
        ],
      },
    ];
  }

  private async bridgePorts(ports: SyncPorts) {
    const store = this.store;
    const state = await this.state();
    if (!store || !state) throw new Error("No upgrade to finish.");
    this.published ??= new IndexedDbPublishIndex(this.publishIndexName(state.did));
    return {
      files: this.files(),
      space: ports,
      legacy: await this.legacySource(),
      store,
      published: this.published,
      yaml: { parse: parseYaml, stringify: stringifyYaml },
    };
  }

  private publishIndexName(did: string): string {
    return `pds-sync-${this.plugin.settings.installId}-publications-${did}`;
  }

  private async legacySource(): Promise<AtprotoLegacySource> {
    return (await this.ports()).legacy;
  }

  private bridgeOptions() {
    return { ...this.options(), deviceName: this.plugin.deviceName };
  }

  private async ports() {
    const state = await this.state();
    if (!state || !reached(state, "spaceCreated")) throw new Error("Create the vault space first.");
    const space = state.space as SpaceRef;
    const vaultId = vaultIdOf(space);
    const legacyKey = await importLegacyKey(this.key(legacyKeySecretId(vaultId)));
    return {
      space,
      vaultKey: this.key(vaultKeySecretId(vaultId)),
      legacy: new AtprotoLegacySource(this.client, legacyKey),
    };
  }

  private key(id: string): Uint8Array {
    const stored = readSecret(this.app, id);
    if (!stored)
      throw new Error(
        "This device lost the upgrade's keys. Start the upgrade again from the passphrase step.",
      );
    return fromBase64(stored);
  }

  private files(): ObsidianVault {
    return new ObsidianVault(this.app, () => ({ mode: "vault", folders: [], excludes: [] }));
  }

  private options() {
    const { syncFolder, publishFlagMigrated } = this.legacy;
    const { publicationUri, publicationUrl } = this.plugin.settings;
    return {
      syncFolder: typeof syncFolder === "string" ? syncFolder : "",
      legacyPublishFlag: publishFlagMigrated !== true,
      publication: publicationUri ? { uri: publicationUri, url: publicationUrl } : null,
    };
  }
}

export function grantsLegacyDelete(scope: string): boolean {
  return scope.split(" ").some((token) => {
    const [resource, query = ""] = token.split("?");
    if (resource !== `repo:${LEGACY_NOTE_COLLECTION}` && resource !== "repo:*") return false;
    const actions = new URLSearchParams(query).getAll("action");
    return actions.length === 0 || actions.includes("delete");
  });
}

export function describeFinish({ deleted, changed, unverified, unreadable }: FinishResult): string {
  const parts = [
    `${deleted.toLocaleString()} old 1.1.x record${deleted === 1 ? "" : "s"} deleted.`,
  ];
  if (changed)
    parts.push(
      `${changed} changed on a 1.1.x device meanwhile: copied in, and deleted on the next try.`,
    );
  if (unverified) parts.push(`${unverified} kept, because their notes aren't in your vault space.`);
  if (unreadable) parts.push(`${unreadable} couldn't be decrypted and were left as they are.`);
  return parts.join(" ");
}

export function legacyKeySecretId(vaultId: string): string {
  return `pds-sync-${vaultId}-legacy-key`;
}

function clearSecret(app: App, id: string): void {
  try {
    if (readSecret(app, id)) writeSecret(app, id, "");
  } catch (err) {
    console.warn(`[pds-sync] couldn't clear the old secret ${id}:`, err);
  }
}

function pendingDeletions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw: { index?: { ref?: { rkey?: unknown } } } | null) => {
    const rkey = raw?.index?.ref?.rkey;
    return typeof rkey === "string" ? [rkey] : [];
  });
}
