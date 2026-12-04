import { isActorIdentifier } from "@atcute/lexicons/syntax";
import { type App, Modal, Notice, Platform, Setting } from "obsidian";
import type { AtpClient } from "../atproto/client";
import { errorMessage } from "../util/errors";

export interface SignInRequest {
  identifier: string;
  scope: string;
}

// Authorization servers drop a pushed request after 5 minutes (the reference PDS's PAR_EXPIRES_IN), and the URL carries no expiry of its own.
const REFRESH_MS = 4 * 60_000;
const USABLE_MS = 4.5 * 60_000;

export function openSignIn(win: Window, url: string): void {
  if (Platform.isMobile) {
    win.open(url);
    return;
  }
  win.open(url, "_external");
  new Notice("Continue in your browser to sign in…");
}

// iOS opens the browser only inside a tap, so the authorize URL is fetched ahead and kept fresh while it's on screen.
export class SignInLink {
  pending: string | null = null;
  private url: string | null = null;
  private key = "";
  private fetchedAt = 0;
  private fetching = false;
  private generation = 0;
  private timer = 0;

  constructor(
    private readonly client: AtpClient,
    private readonly request: () => SignInRequest | null,
  ) {}

  prefetch(): void {
    const request = this.request();
    const key = request && isActorIdentifier(request.identifier) ? keyOf(request) : "";
    if (key === this.key && (this.fetching || this.usable)) return;
    this.reset();
    this.key = key;
    if (request && key) void this.fetch(request);
  }

  async open(win: Window, tapped = true): Promise<boolean> {
    const request = this.request();
    if (!request) throw new Error("Enter your handle first.");
    const ready = keyOf(request) === this.key && this.usable ? this.url : null;
    this.reset();
    if (ready && tapped) {
      openSignIn(win, ready);
      this.prefetch();
      return true;
    }
    const url = ready ?? (await this.authorize(request));
    if (!Platform.isMobile) {
      openSignIn(win, url);
      return true;
    }
    this.pending = url;
    return false;
  }

  openPending(win: Window): void {
    const url = this.pending;
    this.pending = null;
    if (url) openSignIn(win, url);
  }

  button(setting: Setting, label: string, redisplay: () => void): void {
    if (this.pending) {
      setting.setDesc("Continue in your browser.").addButton((b) =>
        b
          .setButtonText("Open sign-in page")
          .setCta()
          .onClick(() => {
            this.openPending(setting.settingEl.win);
            redisplay();
          }),
      );
      return;
    }
    setting.addButton((b) =>
      b
        .setButtonText(label)
        .setCta()
        .onClick(() => {
          this.open(setting.settingEl.win)
            .then((opened) => {
              if (!opened) redisplay();
            })
            .catch((err: unknown) => new Notice(`Sign-in failed: ${errorMessage(err)}`));
        }),
    );
    this.prefetch();
  }

  stop(): void {
    this.reset();
    this.pending = null;
  }

  private get usable(): boolean {
    return this.url !== null && Date.now() - this.fetchedAt < USABLE_MS;
  }

  private reset(): void {
    this.generation++;
    window.clearTimeout(this.timer);
    this.url = null;
    this.key = "";
    this.fetching = false;
  }

  private async fetch(request: SignInRequest): Promise<void> {
    const generation = ++this.generation;
    this.fetching = true;
    try {
      const url = await this.authorize(request);
      if (generation !== this.generation) return;
      this.url = url;
      this.fetchedAt = Date.now();
      this.timer = window.setTimeout(() => {
        if (generation === this.generation) void this.fetch(request);
      }, REFRESH_MS);
    } catch (err) {
      if (generation === this.generation) console.warn("[pds-sync] couldn't prepare sign-in:", err);
    } finally {
      if (generation === this.generation) this.fetching = false;
    }
  }

  private async authorize({ identifier, scope }: SignInRequest): Promise<string> {
    return (await this.client.authorize(identifier, scope)).toString();
  }
}

function keyOf({ identifier, scope }: SignInRequest): string {
  return `${identifier}\n${scope}`;
}

export class SignInModal extends Modal {
  constructor(
    app: App,
    private readonly url: string,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Sign in");
    this.contentEl.createEl("p", {
      text: "Continue in your browser. You'll come back here when you're done.",
    });
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText("Open sign-in page")
        .setCta()
        .onClick(() => {
          openSignIn(this.contentEl.win, this.url);
          this.close();
        }),
    );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
