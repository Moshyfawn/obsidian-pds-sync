import { type App, type Setting, SettingGroup, SettingPage } from "obsidian";
import type { StatusView } from "./statusBar";

export interface SyncIssuesSource {
  readonly status: StatusView;
  onStatusChange(listener: () => void): () => void;
}

export class SyncIssuesPage extends SettingPage {
  private unsubscribe: (() => void) | null = null;
  private shown = "";

  constructor(
    private readonly app: App,
    private readonly source: SyncIssuesSource,
  ) {
    super();
    this.title = "Sync issues";
  }

  display(): void {
    this.unsubscribe?.();
    this.unsubscribe = this.source.onStatusChange(() => this.render());
    this.shown = "";
    this.render();
  }

  hide(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    super.hide();
  }

  private render(): void {
    const { conflicts, tooLarge, unreadable } = this.source.status;
    const key = JSON.stringify([conflicts, tooLarge, unreadable]);
    if (key === this.shown) return;
    this.shown = key;
    const el = this.containerEl;
    el.empty();
    if (conflicts.length === 0 && tooLarge.length === 0 && unreadable.length === 0) {
      el.createDiv({ cls: "setting-item-description", text: "No sync issues." });
      return;
    }
    if (conflicts.length > 0) {
      const group = new SettingGroup(el).setHeading("Conflicted copies");
      for (const path of conflicts)
        group.addSetting((setting) => this.openable(setting.setName(path), path));
    }
    if (tooLarge.length + unreadable.length > 0) {
      const group = new SettingGroup(el).setHeading("Skipped files");
      for (const path of tooLarge)
        group.addSetting((setting) => {
          setting.setName(path).setDesc("Too large");
        });
      for (const { path } of unreadable)
        group.addSetting((setting) => {
          if (path) setting.setName(path).setDesc("Couldn't be read");
          else
            setting
              .setName("A file that couldn't be read")
              .setDesc("Details are in the developer console.");
        });
    }
  }

  private openable(setting: Setting, path: string): void {
    setting.settingEl.addClass("mod-action", "tappable");
    setting.settingEl.addEventListener("click", () => {
      // No public API closes settings, and the opened note would sit hidden behind them.
      (this.app as App & { setting?: { close(): void } }).setting?.close();
      void this.app.workspace.openLinkText(path, "", false);
    });
  }
}
