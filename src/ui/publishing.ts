import {
  debounce,
  type Menu,
  Notice,
  parseYaml,
  type Plugin,
  type Setting,
  type SettingDefinitionItem,
  type TAbstractFile,
  TFile,
} from "obsidian";
import { type AtpClient, SessionExpiredError } from "../atproto/client";
import { grantsPublishing } from "../atproto/scopes";
import {
  AtprotoBlobs,
  AtprotoDocuments,
  listPublications,
  type PublicationOption,
} from "../publisher/atproto";
import { IndexedDbPublishIndex } from "../publisher/indexedDb";
import { LeafletRenderer } from "../publisher/leaflet";
import { MarkpubRenderer } from "../publisher/markpub";
import {
  createPublisher,
  flagged,
  PUBLISH_PROPERTY,
  type Publisher,
  type Skipped,
} from "../publisher/publisher";
import { needsRepair, repairPublication } from "../publisher/repair";
import type { PdsSyncSettings, PublicationFormat } from "../settings";
import type { Vault } from "../vault/vault";
import { RepairPublicationModal } from "./repairPublication";
import { errorMessage } from "../util/errors";

export interface PublishingHost extends Plugin {
  settings: PdsSyncSettings;
  client: AtpClient;
  saveSettings(): Promise<void>;
  connect(): Promise<void>;
}

const CREATE_LINKS: [string, string][] = [
  ["Leaflet", "https://leaflet.pub"],
  ["pckt", "https://pckt.blog"],
  ["Sequoia", "https://sequoia.pub"],
];

export class Publishing {
  private publisher: Publisher | null = null;
  private index: IndexedDbPublishIndex | null = null;
  private key = "";
  private layoutReady = false;
  private reportedError = "";
  private repairing = false;
  private running: Promise<unknown> = Promise.resolve();
  private reportedSkips = new Set<string>();
  private readonly scheduled = debounce(() => void this.reconcile(true), 5000, true);

  constructor(
    private readonly host: PublishingHost,
    private readonly vault: Vault,
    private readonly files: Vault,
  ) {}

  load(): void {
    const { host } = this;
    (
      host as { registerPropertyType?: (name: string, type: string) => void }
    ).registerPropertyType?.(PUBLISH_PROPERTY, "checkbox");
    host.registerEvent(
      host.app.workspace.on("file-menu", (menu, file) => this.fileMenu(menu, file)),
    );
    host.register(host.client.onStateChange(() => this.refresh()));
    // Before layout ready the vault lists no files, and reconcile would unpublish every note.
    host.app.workspace.onLayoutReady(() => {
      this.layoutReady = true;
      host.register(this.vault.watch(() => this.publisher && this.scheduled()));
      this.refresh();
    });
  }

  dispose(): void {
    this.scheduled.cancel();
    this.publisher?.dispose();
    this.index?.close();
    this.publisher = null;
    this.index = null;
    this.key = "";
  }

  private get leaflet(): boolean {
    const { publicationFormat, publicationLeaflet } = this.host.settings;
    return publicationFormat === "leaflet" || (publicationFormat === "auto" && publicationLeaflet);
  }

  refresh(): void {
    const { settings, client } = this.host;
    const live =
      this.layoutReady &&
      !this.repairing &&
      settings.publishing &&
      settings.publicationUri !== "" &&
      client.isLoggedIn &&
      grantsPublishing(client.grantedScope);
    const leaflet = this.leaflet;
    const key = live
      ? [client.did, settings.publicationUri, settings.publicationUrl, leaflet].join("\n")
      : "";
    if (key === this.key) return;
    this.dispose();
    if (!key) return;
    this.key = key;
    this.index = new IndexedDbPublishIndex(
      `pds-sync-${settings.installId}-publications-${client.did}`,
    );
    this.publisher = createPublisher(
      {
        vault: this.vault,
        files: this.files,
        documents: new AtprotoDocuments(client),
        index: this.index,
        renderer: leaflet ? new LeafletRenderer() : new MarkpubRenderer(),
        blobs: new AtprotoBlobs(client),
      },
      { publication: { uri: settings.publicationUri, url: settings.publicationUrl }, parseYaml },
    );
    this.publisher.onStatus((status) => {
      if (status.state === "idle") this.reportSkips(status.skipped, leaflet);
    });
    void this.reconcile(true);
    if (!settings.publicationRepairPrompted && needsRepair(settings.publicationUri, client.did)) {
      settings.publicationRepairPrompted = true;
      void this.host.saveSettings();
      this.openRepair();
    }
  }

  private openRepair(redisplay?: () => void): void {
    const name = this.host.settings.publicationName || "This publication";
    new RepairPublicationModal(this.host.app, name, async () => {
      const repaired = await this.repair();
      redisplay?.();
      return repaired;
    }).open();
  }

  private async repair(): Promise<PublicationOption> {
    const { settings, client } = this.host;
    this.repairing = true;
    this.dispose();
    try {
      await this.running;
      const repaired = await repairPublication(client, settings.publicationUri);
      await this.select(repaired);
      return repaired;
    } finally {
      this.repairing = false;
      this.refresh();
    }
  }

  private async reconcile(quiet: boolean): Promise<boolean> {
    const { publisher } = this;
    if (!publisher) return false;
    try {
      const run = publisher.reconcile();
      this.running = run.catch(() => {});
      await run;
      this.reportedError = "";
      return true;
    } catch (err) {
      if (err instanceof SessionExpiredError) return false;
      console.error("[pds-sync] publishing failed:", err);
      const message = errorMessage(err);
      if (!quiet || message !== this.reportedError)
        new Notice(`PDS Sync: publishing failed - ${message}`);
      this.reportedError = message;
      return false;
    }
  }

  private reportSkips(skipped: Skipped[], leaflet: boolean): void {
    const messages = new Set(skipped.map((skip) => skipMessage(skip, leaflet)));
    for (const message of messages) if (!this.reportedSkips.has(message)) new Notice(message);
    this.reportedSkips = messages;
  }

  private async setEnabled(on: boolean): Promise<void> {
    const { settings, client } = this.host;
    settings.publishing = on;
    await this.host.saveSettings();
    if (on && client.isLoggedIn && !grantsPublishing(client.grantedScope))
      await this.host.connect();
    this.refresh();
  }

  private async select(publication: PublicationOption | null): Promise<void> {
    Object.assign(this.host.settings, {
      publicationUri: publication?.uri ?? "",
      publicationName: publication?.name ?? "",
      publicationUrl: publication?.url ?? "",
      publicationLeaflet: publication?.leaflet ?? false,
    });
    await this.host.saveSettings();
    this.refresh();
  }

  private fileMenu(menu: Menu, file: TAbstractFile): void {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    const frontmatter = this.host.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!flagged(frontmatter?.[PUBLISH_PROPERTY])) {
      menu.addItem((item) =>
        item
          .setTitle("Publish to atproto")
          .setIcon("globe")
          .onClick(() => void this.publish(file)),
      );
      return;
    }
    menu.addItem((item) =>
      item
        .setTitle("Copy public link")
        .setIcon("link")
        .onClick(() => void this.copyLink(file)),
    );
  }

  private async publish(file: TFile): Promise<void> {
    await this.host.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
      fm[PUBLISH_PROPERTY] = true;
    });
    if (!this.publisher) {
      new Notice(
        this.host.settings.publishing
          ? "PDS Sync: marked for publishing. Choose a publication in PDS Sync settings to publish it."
          : "PDS Sync: marked for publishing. Turn on publishing in PDS Sync settings to publish it.",
      );
      return;
    }
    if (await this.reconcile(false)) new Notice(`PDS Sync: published ${file.basename}.`);
  }

  private async copyLink(file: TFile): Promise<void> {
    const url = await this.publisher?.publicUrl(file.path);
    if (!url) {
      new Notice("PDS Sync: this note isn't published yet.");
      return;
    }
    await navigator.clipboard.writeText(url);
    new Notice(`PDS Sync: copied ${url}`);
  }

  settingDefinitions(redisplay: () => void): SettingDefinitionItem[] {
    const { settings, client } = this.host;
    const live = () => settings.publishing && client.isLoggedIn;
    return [
      {
        type: "group",
        heading: "Publishing",
        items: [
          {
            name: "Publish notes",
            desc: `Publish notes with ${PUBLISH_PROPERTY} ticked to a standard.site publication, as a one-way public copy. Turning this on asks you to authorize publishing access.`,
            render: (setting) => {
              setting.addToggle((t) =>
                t.setValue(settings.publishing).onChange(async (on) => {
                  await this.setEnabled(on);
                  redisplay();
                }),
              );
            },
          },
          {
            name: "Publication",
            desc: "Sign in to choose a publication.",
            visible: () => settings.publishing && !client.isLoggedIn,
          },
          {
            name: "Publishing access",
            desc: "This sign-in doesn't include publishing access yet.",
            visible: () => live() && !grantsPublishing(client.grantedScope),
            render: (setting) => {
              setting.addButton((b) =>
                b
                  .setButtonText("Authorize")
                  .setCta()
                  .onClick(() => void this.host.connect()),
              );
            },
          },
          {
            name: "Publication",
            visible: live,
            render: (setting) => this.publicationPicker(setting, redisplay),
          },
          {
            name: "Repair publication",
            desc: 'This publication is stored under the record key "self", which standard.site doesn\'t allow. Repair moves it to a valid key and points your posts at it.',
            visible: () =>
              live() &&
              grantsPublishing(client.grantedScope) &&
              needsRepair(settings.publicationUri, client.did),
            render: (setting) => {
              setting.addButton((b) =>
                b.setButtonText("Repair…").onClick(() => this.openRepair(redisplay)),
              );
            },
          },
          {
            name: "Post format",
            desc: "Leaflet publications get native Leaflet blocks; any other gets portable markpub, which Standard Reader and Inkwell render. Choose one if the publication is detected wrongly.",
            visible: () => live() && settings.publicationUri !== "",
            render: (setting) => {
              setting.addDropdown((d) =>
                d
                  .addOptions({
                    auto: `Automatic (${settings.publicationLeaflet ? "Leaflet blocks" : "markpub"})`,
                    markpub: "markpub",
                    leaflet: "Leaflet blocks",
                  } satisfies Record<PublicationFormat, string>)
                  .setValue(settings.publicationFormat)
                  .onChange(async (format) => {
                    settings.publicationFormat = format as PublicationFormat;
                    await this.host.saveSettings();
                    this.refresh();
                  }),
              );
            },
          },
        ],
      },
    ];
  }

  private async redetect(leaflet: boolean, redisplay: () => void): Promise<void> {
    this.host.settings.publicationLeaflet = leaflet;
    await this.host.saveSettings();
    this.refresh();
    redisplay();
  }

  private publicationPicker(row: Setting, redisplay: () => void): void {
    const { settings, client } = this.host;
    const options = new Map<string, PublicationOption>();
    if (settings.publicationUri) {
      options.set(settings.publicationUri, {
        uri: settings.publicationUri,
        name: settings.publicationName || settings.publicationUrl || "Untitled publication",
        url: settings.publicationUrl,
        leaflet: settings.publicationLeaflet,
      });
    }
    row.setDesc(
      createFragment((f) => {
        f.appendText("No publication yet? Create one in ");
        CREATE_LINKS.forEach(([name, href], i) => {
          if (i > 0) f.appendText(i === CREATE_LINKS.length - 1 ? " or " : ", ");
          f.createEl("a", { text: name, href });
        });
        f.appendText(".");
      }),
    );
    row.addDropdown((d) => {
      d.addOption("", "Choose…");
      for (const option of options.values()) d.addOption(option.uri, option.name);
      d.setValue(settings.publicationUri).setDisabled(true);
      d.onChange(async (uri) => {
        await this.select(options.get(uri) ?? null);
        redisplay();
      });
      void listPublications(client)
        .then((listed) => {
          for (const option of listed) {
            if (option.uri === settings.publicationUri) {
              options.set(option.uri, option);
              if (option.leaflet !== settings.publicationLeaflet)
                void this.redetect(option.leaflet, redisplay);
            } else if (!options.has(option.uri)) {
              options.set(option.uri, option);
              d.addOption(option.uri, option.name);
            }
          }
          d.setDisabled(false);
        })
        .catch((err) => {
          row.setDesc(`Couldn't list publications - ${errorMessage(err)}`);
        });
    });
    row.addExtraButton((b) => b.setIcon("refresh-cw").setTooltip("Refresh").onClick(redisplay));
  }
}

function skipMessage(skip: Skipped, leaflet: boolean): string {
  const note = skip.path.split("/").pop()!.replace(/\.md$/i, "");
  if (skip.reason === "too long")
    return leaflet
      ? `PDS Sync: ${note} is too long for a Leaflet post, so it wasn't published. Nothing was cut; shorten or split it.`
      : `PDS Sync: ${note} is too long to publish.`;
  const image = skip.image.split("/").pop();
  if (skip.reason === "image not found")
    return `PDS Sync: published ${note} without ${image}, which isn't in the vault.`;
  return `PDS Sync: published ${note} without ${image}, which is over the image size limit.`;
}
