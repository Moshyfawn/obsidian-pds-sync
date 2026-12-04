import { type App, Modal, Notice, Setting } from "obsidian";
import type { PublicationOption } from "../publisher/atproto";
import { wellKnownUrl } from "../publisher/repair";
import { errorMessage } from "../util/errors";

export class RepairPublicationModal extends Modal {
  constructor(
    app: App,
    private readonly name: string,
    private readonly repair: () => Promise<PublicationOption | null>,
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
      text: `${this.name} was saved in a way some apps can't read, so they may not show it.`,
    });
    el.createEl("p", {
      text: "Repair makes a corrected copy, moves your posts to it and removes the old one. Your posts keep their links. If your site has a verification file, you'll update it afterwards.",
    });
    if (error) {
      el.createEl("p", {
        text: `Repair failed: ${error}. Try again to continue where it stopped.`,
        cls: "mod-warning",
      });
    }
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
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

  private done(publication: PublicationOption | null): void {
    const el = this.contentEl;
    el.empty();
    if (!publication) {
      el.createEl("p", { text: `${this.name} is already repaired.` });
      this.closeButton(new Setting(el));
      return;
    }
    const wellKnown = wellKnownUrl(publication.url) ?? "/.well-known/site.standard.publication";
    el.createEl("p", {
      text: `${publication.name} is repaired. If your site has a verification file at ${wellKnown}, change it to return exactly this address:`,
    });
    el.createEl("pre").createEl("code", { text: publication.uri });
    const buttons = new Setting(el).addButton((b) =>
      b.setButtonText("Copy").onClick(async () => {
        await navigator.clipboard.writeText(publication.uri);
        new Notice("Address copied.");
      }),
    );
    this.closeButton(buttons);
  }

  private closeButton(setting: Setting): void {
    setting.addButton((b) =>
      b
        .setButtonText("Done")
        .setCta()
        .onClick(() => this.close()),
    );
  }
}
