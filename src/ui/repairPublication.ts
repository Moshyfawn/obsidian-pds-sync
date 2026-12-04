import { type App, Modal, Notice, Setting } from "obsidian";
import type { PublicationOption } from "../publisher/atproto";
import { wellKnownUrl } from "../publisher/repair";
import { errorMessage } from "../util/errors";

export class RepairPublicationModal extends Modal {
  constructor(
    app: App,
    private readonly name: string,
    private readonly repair: () => Promise<PublicationOption>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Repair publication");
    this.ask();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private ask(error?: string): void {
    const el = this.contentEl;
    el.empty();
    el.createEl("p", {
      text: `${this.name} is stored under the record key "self", which standard.site doesn't allow, so apps that check keys may not show it.`,
    });
    el.createEl("p", {
      text: "Repair copies it to a valid key, points every post at the copy and deletes the old record. Your posts keep their links. Afterwards, your site needs to serve the new address. Not now changes nothing.",
    });
    if (error) {
      el.createEl("p", {
        text: `Repair failed - ${error}. Running it again picks up where it stopped.`,
        cls: "mod-warning",
      });
    }
    new Setting(el)
      .addButton((b) => b.setButtonText("Not now").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText("Repair")
          .setCta()
          .onClick(async () => {
            b.setDisabled(true).setButtonText("Repairing…");
            try {
              this.done(await this.repair());
            } catch (err) {
              console.error("[pds-sync] publication repair failed:", err);
              this.ask(errorMessage(err));
            }
          }),
      );
  }

  private done(publication: PublicationOption): void {
    const el = this.contentEl;
    el.empty();
    el.createEl("p", { text: `${publication.name} now lives at:` });
    el.createEl("pre").createEl("code", { text: publication.uri });
    const wellKnown = wellKnownUrl(publication.url);
    el.createEl("p", {
      text: `So readers can verify your site, update ${wellKnown ?? "/.well-known/site.standard.publication on your site"} to return exactly this address, replacing the old one ending in /self.`,
    });
    new Setting(el)
      .addButton((b) =>
        b.setButtonText("Copy address").onClick(async () => {
          await navigator.clipboard.writeText(publication.uri);
          new Notice("PDS Sync: copied the publication address.");
        }),
      )
      .addButton((b) =>
        b
          .setButtonText("Done")
          .setCta()
          .onClick(() => this.close()),
      );
  }
}
