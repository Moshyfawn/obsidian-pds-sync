import { type App, type Setting, SettingGroup, SettingPage } from "obsidian";
import { issueGroups, type StatusView } from "./status";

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
    const groups = issueGroups(this.source.status);
    const key = JSON.stringify(groups);
    if (key === this.shown) return;
    this.shown = key;
    const el = this.containerEl;
    el.empty();
    if (groups.length === 0) {
      el.createDiv({ cls: "setting-item-description", text: "No sync issues." });
      return;
    }
    for (const { heading, issues } of groups) {
      const group = new SettingGroup(el).setHeading(heading);
      for (const { name, reason, open } of issues)
        group.addSetting((setting) => {
          setting.setName(name);
          if (reason) setting.setDesc(reason);
          if (open) this.openable(setting, open);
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
