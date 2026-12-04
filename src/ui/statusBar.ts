import { Menu, setIcon } from "obsidian";
import {
  initialStatus,
  issueGroups,
  progressText,
  rateLimited,
  resumeTime,
  type StatusState,
  type StatusView,
  statusText,
} from "./status";
import { plural } from "../util/plural";

export interface StatusActions {
  syncNow(): void;
  reconnect(): void;
  unlock(): void;
  open(path: string): void;
}

const ICONS: Record<StatusState, string> = {
  off: "cloud-off",
  idle: "check",
  syncing: "refresh-cw",
  error: "alert-triangle",
  reconnect: "log-in",
  locked: "lock",
  unsupported: "cloud-off",
  held: "alert-triangle",
};

export class SyncStatusBar {
  private readonly view = initialStatus();

  constructor(
    private readonly el: HTMLElement,
    private readonly actions: StatusActions,
  ) {
    el.addClass("mod-clickable");
    el.addEventListener("click", (evt) => this.popover(evt));
  }

  update(patch: Partial<StatusView>): void {
    Object.assign(this.view, patch);
    const { view } = this;
    const { state, conflicts, hold } = view;
    const parts = [
      state === "syncing"
        ? progressText(view)
        : state === "held"
          ? `PDS Sync: ${hold?.label ?? "Paused"}`
          : "",
      rateLimited(view) ? `paused until ${resumeTime(view)}` : "",
      conflicts.length > 0 ? plural(conflicts.length, "conflicted copy", "conflicted copies") : "",
    ];
    this.el.empty();
    setIcon(this.el.createSpan(), ICONS[state]);
    const text = parts.filter(Boolean).join(" · ");
    if (text) this.el.createSpan({ text: ` ${text}` });
    this.el.setAttribute("aria-label", `PDS Sync: ${statusText(view)}`);
  }

  private popover(evt: MouseEvent): void {
    const { view } = this;
    const { state, hold } = view;
    const menu = new Menu();
    menu.addItem((item) => item.setTitle(`PDS Sync: ${statusText(view)}`).setIsLabel(true));
    if (state === "reconnect") {
      menu.addItem((item) =>
        item
          .setTitle("Sign in")
          .setIcon("log-in")
          .onClick(() => this.actions.reconnect()),
      );
    } else if (state === "held" && hold) {
      menu.addItem((item) =>
        item
          .setTitle(hold.action)
          .setIcon("arrow-up-circle")
          .onClick(() => hold.run()),
      );
    } else if (state === "locked") {
      menu.addItem((item) =>
        item
          .setTitle("Unlock vault…")
          .setIcon("lock-open")
          .onClick(() => this.actions.unlock()),
      );
    } else if (state !== "off" && state !== "unsupported" && state !== "held") {
      menu.addItem((item) =>
        item
          .setTitle("Sync now")
          .setIcon("refresh-cw")
          .onClick(() => this.actions.syncNow()),
      );
    }
    for (const { heading, issues } of issueGroups(view)) {
      menu.addSeparator();
      menu.addItem((item) => item.setTitle(heading).setIsLabel(true));
      for (const { name, reason, icon, open } of issues) {
        menu.addItem((item) => {
          item.setTitle(reason ? `${name} · ${reason}` : name).setIcon(icon);
          if (open) item.onClick(() => this.actions.open(open));
          else item.setDisabled(true);
        });
      }
    }
    menu.showAtMouseEvent(evt);
  }
}
