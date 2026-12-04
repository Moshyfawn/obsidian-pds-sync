import { Menu, setIcon } from "obsidian";
import type { Unreadable } from "../engine/engine";

export type StatusState =
  | "off"
  | "idle"
  | "syncing"
  | "error"
  | "reconnect"
  | "locked"
  | "unsupported"
  | "held";

export interface StatusView {
  state: StatusState;
  progress: { done: number; total: number } | null;
  conflicts: string[];
  tooLarge: string[];
  unreadable: Unreadable[];
  rateLimitedUntil: Date | null;
  error: string;
  hold: SyncHold | null;
  lastSynced: Date | null;
}

export interface SyncHold {
  label: string;
  message: string;
  action: string;
  run(): void;
}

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

const count = (n: number) => n.toLocaleString();

export function initialStatus(): StatusView {
  return {
    state: "off",
    progress: null,
    conflicts: [],
    tooLarge: [],
    unreadable: [],
    rateLimitedUntil: null,
    error: "",
    hold: null,
    lastSynced: null,
  };
}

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
    const { state, conflicts } = this.view;
    const progress = this.progressText();
    const parts = [
      state === "syncing" ? progress : state === "held" ? `PDS Sync: ${this.headline()}` : "",
      this.rateLimited() ? `rate limited until ${this.resumeTime()}` : "",
      conflicts.length > 0 ? `${count(conflicts.length)} conflicts` : "",
    ];
    this.el.empty();
    setIcon(this.el.createSpan(), ICONS[state]);
    const text = parts.filter(Boolean).join(" · ");
    if (text) this.el.createSpan({ text: ` ${text}` });
    this.el.setAttribute("aria-label", `PDS Sync: ${this.headline()}`);
  }

  private progressText(): string {
    const { progress } = this.view;
    return progress && progress.total > 0
      ? `${count(progress.done)} / ${count(progress.total)}`
      : "";
  }

  private rateLimited(): boolean {
    const { state, rateLimitedUntil } = this.view;
    return (state === "syncing" || state === "error") && rateLimitedUntil !== null;
  }

  private resumeTime(): string {
    return (
      this.view.rateLimitedUntil?.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) ??
      ""
    );
  }

  private headline(): string {
    const { state, error } = this.view;
    if (this.rateLimited())
      return `your PDS is limiting how fast sync can write - resuming at ${this.resumeTime()}`;
    switch (state) {
      case "off":
        return "not connected";
      case "idle":
        return "synced";
      case "syncing":
        return this.progressText() ? `syncing ${this.progressText()}` : "syncing…";
      case "error":
        return `sync failed, retrying - ${error}`;
      case "reconnect":
        return "session expired - sync is paused, local changes are kept";
      case "locked":
        return "vault locked";
      case "unsupported":
        return "your PDS doesn't support spaces yet";
      case "held":
        return this.view.hold?.label ?? "paused";
    }
  }

  private popover(evt: MouseEvent): void {
    const { state, conflicts, tooLarge, unreadable } = this.view;
    const menu = new Menu();
    menu.addItem((item) => item.setTitle(`PDS Sync: ${this.headline()}`).setIsLabel(true));
    if (state === "reconnect") {
      menu.addItem((item) =>
        item
          .setTitle("Reconnect")
          .setIcon("log-in")
          .onClick(() => this.actions.reconnect()),
      );
    } else if (state === "held" && this.view.hold) {
      const { hold } = this.view;
      menu.addItem((item) =>
        item
          .setTitle(hold.action)
          .setIcon("arrow-up-circle")
          .onClick(() => hold.run()),
      );
    } else if (state === "locked") {
      menu.addItem((item) =>
        item
          .setTitle("Unlock…")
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
    if (conflicts.length > 0) menu.addSeparator();
    for (const path of conflicts) {
      menu.addItem((item) =>
        item
          .setTitle(`Conflict copy: ${path}`)
          .setIcon("git-fork")
          .onClick(() => this.actions.open(path)),
      );
    }
    if (tooLarge.length > 0) menu.addSeparator();
    for (const path of tooLarge) {
      menu.addItem((item) =>
        item.setTitle(`${path} (not synced: too large)`).setIcon("ban").setDisabled(true),
      );
    }
    if (unreadable.length > 0) menu.addSeparator();
    for (const { rkey, path } of unreadable) {
      const title = path
        ? `${path} (not synced: its record couldn't be read)`
        : `A record that couldn't be read (${rkey})`;
      menu.addItem((item) => item.setTitle(title).setIcon("file-warning").setDisabled(true));
    }
    menu.showAtMouseEvent(evt);
  }
}
