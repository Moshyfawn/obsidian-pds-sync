import type { SyncReason } from "./engine/engine";

export type SyncOutcome = "synced" | "failed" | "paused";

export interface AutoSyncTiming {
  enabled: boolean;
  intervalMinutes: number;
}

const CHANGE_DELAY = 10_000;
const RETRY_DELAYS = [15, 30, 60, 120, 300, 600].map((s) => s * 1000);

export class AutoSync {
  private started = false;
  private interval: number | undefined;
  private changeTimer: number | undefined;
  private retryTimer: number | undefined;
  private failures = 0;

  constructor(
    private readonly sync: (reason: SyncReason) => Promise<SyncOutcome>,
    private readonly timing: () => AutoSyncTiming,
    private readonly resumeAt: () => number = () => 0,
  ) {}

  start(): void {
    this.started = true;
    this.reschedule();
    this.trigger("open");
  }

  trigger(reason: SyncReason): void {
    if (this.started && this.timing().enabled) void this.attempt(reason);
  }

  changed(): void {
    if (!this.started || !this.timing().enabled) return;
    window.clearTimeout(this.changeTimer);
    this.changeTimer = window.setTimeout(() => this.trigger("change"), CHANGE_DELAY);
  }

  reschedule(): void {
    window.clearInterval(this.interval);
    this.interval = undefined;
    const { enabled, intervalMinutes } = this.timing();
    if (!this.started || !enabled || intervalMinutes <= 0) return;
    this.interval = window.setInterval(() => this.trigger("interval"), intervalMinutes * 60_000);
  }

  dispose(): void {
    this.started = false;
    window.clearInterval(this.interval);
    window.clearTimeout(this.changeTimer);
    this.clearRetry();
  }

  private async attempt(reason: SyncReason): Promise<void> {
    const outcome = await this.sync(reason);
    if (!this.started) return;
    if (outcome !== "failed") {
      if (outcome === "synced") this.failures = 0;
      return this.clearRetry();
    }
    if (this.retryTimer !== undefined) return;
    const backoff = RETRY_DELAYS[Math.min(this.failures++, RETRY_DELAYS.length - 1)];
    const delay = Math.max(backoff, this.resumeAt() - Date.now());
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = undefined;
      this.trigger(reason);
    }, delay);
  }

  private clearRetry(): void {
    window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
}
