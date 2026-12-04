import type { Unreadable } from "../engine/engine";
import { plural } from "../util/plural";
import { timeAgo } from "../util/time";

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
  pausedUntil: string;
  action: string;
  run(): void;
}

export interface SyncIssue {
  name: string;
  reason: string | null;
  icon: string;
  open: string | null;
}

export interface SyncIssueGroup {
  heading: string;
  issues: SyncIssue[];
}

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

export function progressText({ progress }: StatusView): string {
  return progress && progress.total > 0
    ? `${progress.done.toLocaleString()} / ${progress.total.toLocaleString()}`
    : "";
}

export function rateLimited({ state, rateLimitedUntil }: StatusView): boolean {
  return (state === "syncing" || state === "error") && rateLimitedUntil !== null;
}

export function resumeTime({ rateLimitedUntil }: StatusView): string {
  return rateLimitedUntil?.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) ?? "";
}

export function statusText(view: StatusView): string {
  const { state, error, hold, lastSynced } = view;
  if (rateLimited(view))
    return `Your hosting provider is limiting uploads. Resuming at ${resumeTime(view)}.`;
  switch (state) {
    case "syncing": {
      const progress = progressText(view);
      return progress ? `Syncing ${progress}` : "Syncing…";
    }
    case "idle":
      return lastSynced ? `Synced ${timeAgo(lastSynced)}` : "Not synced yet";
    case "error":
      return `Sync failed: ${error}`;
    case "reconnect":
      return "Paused until you sign in again";
    case "locked":
      return "Paused until you unlock this vault";
    case "held":
      return hold ? `Paused until ${hold.pausedUntil}` : "Paused";
    case "unsupported":
      return "Your hosting provider doesn't support spaces yet";
    case "off":
      return "Not connected";
  }
}

export function issueSummary({ conflicts, tooLarge, unreadable }: StatusView): string {
  const skipped = tooLarge.length + unreadable.length;
  return [
    conflicts.length > 0 ? plural(conflicts.length, "conflicted copy", "conflicted copies") : "",
    skipped > 0 ? plural(skipped, "skipped file") : "",
  ]
    .filter(Boolean)
    .join(", ");
}

export function issueGroups({ conflicts, tooLarge, unreadable }: StatusView): SyncIssueGroup[] {
  const skipped: SyncIssue[] = [
    ...tooLarge.map((path) => ({ name: path, reason: "Too large", icon: "ban", open: null })),
    ...unreadable.map(({ path }) => ({
      name: path ?? "A file that couldn't be read",
      reason: path ? "Couldn't be read" : "Details are in the developer console.",
      icon: "file-warning",
      open: null,
    })),
  ];
  return [
    {
      heading: "Conflicted copies",
      issues: conflicts.map((path) => ({ name: path, reason: null, icon: "git-fork", open: path })),
    },
    { heading: "Skipped files", issues: skipped },
  ].filter((group) => group.issues.length > 0);
}
