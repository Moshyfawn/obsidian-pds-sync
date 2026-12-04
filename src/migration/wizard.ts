import { type App, debounce, Setting } from "obsidian";
import type { SignInLink } from "../ui/signIn";
import { StepModal } from "../ui/steps";
import type { MigrationProgress } from "./migrate";
import { reached, type Phase, type Scope } from "./store";
import { QUIET_DAYS } from "./bridge";
import { describeFinish, type LegacyUpgrade, type VaultChoice } from "./upgrade";
import { errorMessage } from "../util/errors";
import { plural } from "../util/plural";

const PHASE_TEXT: Partial<Record<Phase, string>> = {
  reconciled: "Bringing in edits from your other devices",
  mapped: "Recording which notes were synced",
  stripped: "Tidying note properties",
  pushed: "Copying notes into your remote vault",
};

export class UpgradeWizard extends StepModal {
  private unsubscribe: (() => void) | null = null;
  private link: SignInLink | null = null;
  private readonly prefetch = debounce(() => this.link?.prefetch(), 800, true);

  constructor(
    app: App,
    private readonly upgrade: LegacyUpgrade,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Upgrade to PDS Sync 2.0");
    this.intro();
  }

  onClose(): void {
    this.unsubscribe?.();
    this.stopSignIn();
    super.onClose();
  }

  private stopSignIn(): void {
    this.prefetch.cancel();
    this.link?.stop();
    this.link = null;
  }

  private intro(): void {
    this.stopSignIn();
    const el = this.steps.page(
      "PDS Sync 2.0 moves your synced notes out of your public account data into a private remote vault, still encrypted with your password.",
    );
    el.createEl("p", {
      text: "Nothing is deleted now. Your old copies stay in your account, so devices still on 1.1 keep working, and you can go back.",
    });
    this.steps.footer(el, null, "Continue", () => this.route());
  }

  private async route(): Promise<void> {
    if (!this.upgrade.client.isLoggedIn) return this.signIn();
    this.stopSignIn();
    await this.upgrade.signedIn();
    const state = await this.upgrade.state();
    if (!reached(state, "spaceCreated")) return this.passphrase();
    if (!state?.scope) return this.chooseScope();
    return this.progress(null);
  }

  private signIn(): void {
    const el = this.steps.page("2.0 signs in through your browser. App passwords no longer work.");
    let handle = this.upgrade.identifier;
    this.stopSignIn();
    const link = this.upgrade.signInLink(() => handle);
    this.link = link;
    new Setting(el).setName("Handle").addText((t) =>
      t
        .setPlaceholder("you.bsky.social")
        .setValue(handle)
        .onChange((v) => {
          handle = v;
          this.prefetch();
        }),
    );
    link.prefetch();
    this.unsubscribe?.();
    this.unsubscribe = this.upgrade.client.onStateChange((state) => {
      if (state === "signedIn") void this.route();
    });
    this.steps.footer(
      el,
      () => this.intro(),
      "Sign in",
      async (button) => {
        if (!handle.trim()) throw new Error("Enter your handle.");
        const opening = link.open(el.win);
        void opening.catch(() => {});
        await this.upgrade.saveIdentifier(handle);
        if (!(await opening)) return this.continueInBrowser(link);
        button.setButtonText("Waiting for your browser…");
      },
    );
  }

  private continueInBrowser(link: SignInLink): void {
    const el = this.steps.page("Continue in your browser.");
    this.steps.footer(
      el,
      () => this.signIn(),
      "Open sign-in page",
      async (button) => {
        link.openPending(el.win);
        button.setButtonText("Waiting for your browser…");
      },
    );
  }

  private passphrase(): void {
    const el = this.steps.page(
      "Enter the encryption password you used in 1.1. It keeps protecting your notes.",
    );
    let passphrase = this.upgrade.storedPassphrase();
    new Setting(el).setName("Encryption password").addText((t) => {
      t.inputEl.type = "password";
      t.setValue(passphrase).onChange((v) => (passphrase = v));
    });
    this.steps.footer(el, null, "Continue", async (button) => {
      if (!passphrase) throw new Error("Enter your encryption password.");
      button.setButtonText("Checking…");
      const choice = await this.upgrade.unlock(passphrase);
      if (choice.kind === "new") return this.recovery(choice);
      await this.upgrade.createSpace(choice);
      this.chooseScope(
        "This account already has a remote vault from another device, so this device joins it.",
      );
    });
  }

  private recovery(choice: Extract<VaultChoice, { kind: "new" }>): void {
    this.steps.recoveryStep(
      "New in 2.0: a recovery key. If you forget your encryption password, it's the only way back in. It won't be shown again.",
      choice.recoveryCode,
      () => this.passphrase(),
      "Create vault",
      async () => {
        await this.upgrade.createSpace(choice);
        this.chooseScope();
      },
    );
  }

  private chooseScope(note?: string): void {
    const el = this.steps.page("What should sync? 1.1 synced only the notes you flagged.");
    if (note) el.createEl("p", { text: note, cls: "setting-item-description" });
    let scope: Scope = "flagged";
    new Setting(el)
      .setName("Sync")
      .setDesc(
        "Flagged notes keep syncing as they did: pds: true becomes atproto_sync: true. You can change this later.",
      )
      .addDropdown((d) =>
        d
          .addOption("flagged", "Only notes I flagged")
          .addOption("vault", "My whole vault, encrypted")
          .setValue(scope)
          .onChange((v) => (scope = v as Scope)),
      );
    this.steps.footer(el, null, "Continue", async () => void this.review(scope));
  }

  private async review(scope: Scope): Promise<void> {
    const el = this.steps.page("Counting your notes…");
    let plan: Awaited<ReturnType<LegacyUpgrade["plan"]>>;
    try {
      plan = await this.upgrade.plan(scope);
    } catch (err) {
      el.setText(`Couldn't read your notes: ${errorMessage(err)}`);
      el.addClass("mod-warning");
      this.steps.footer(
        el,
        () => this.chooseScope(),
        "Try again",
        () => this.review(scope),
      );
      return;
    }
    el.empty();
    el.createEl("p", {
      text: `${plural(plan.copied, "note")} copied, ${plural(plan.relinked, "published post")} re-linked, 0 deleted.`,
    });
    const details = el.createEl("ul");
    if (plan.restored) {
      const queued = plan.pending
        ? `, including ones you deleted here (${plan.pending} queued for deletion)`
        : "";
      details.createEl("li", {
        text: `${plural(plan.restored, "note")} only in your account come back${queued}.`,
      });
    }
    if (plan.conflicts) {
      details.createEl("li", {
        text: `${plural(plan.conflicts, "note")} changed both here and elsewhere get a conflicted copy.`,
      });
    }
    if (plan.unreadable) {
      details.createEl("li", {
        text: `${plural(plan.unreadable, "note")} couldn't be decrypted with this password and stay as they are.`,
        cls: "mod-warning",
      });
    }
    details.createEl("li", {
      text: "Published posts keep their links and are re-rendered, without %%comments%%.",
    });
    this.steps.footer(
      el,
      () => this.chooseScope(),
      "Start",
      async () => void this.progress(scope),
    );
  }

  private async progress(scope: Scope | null): Promise<void> {
    const el = this.steps.page(
      "Upgrading. You can close this window; reopen it from Settings → PDS Sync to check on it.",
    );
    const status = el.createEl("p");
    try {
      await this.upgrade.start(scope, (progress) => status.setText(progressText(progress)));
    } catch (err) {
      status.setText(
        `The upgrade stopped: ${errorMessage(err)}. Nothing was lost; it picks up where it left off.`,
      );
      status.addClass("mod-warning");
      this.steps.footer(el, null, "Try again", async () => void this.progress(null));
      return;
    }
    this.done();
  }

  private done(): void {
    const el = this.steps.page("Done. Your notes now sync through your remote vault.");
    el.createEl("p", {
      text: "Your 1.1 copies are still in your account and nothing was deleted, so upgrade your other devices whenever you like. Until then, edits made on a device still on 1.1 are copied into your remote vault.",
    });
    el.createEl("p", {
      text: `Old copies are deleted after ${QUIET_DAYS} days without 1.1 edits, or sooner with Finish migration in Settings → PDS Sync.`,
    });
    closeButton(el, () => this.close());
  }
}

export class FinishMigrationModal extends StepModal {
  private readonly link: SignInLink;
  private needsGrant = false;

  constructor(
    app: App,
    private readonly upgrade: LegacyUpgrade,
  ) {
    super(app);
    this.link = upgrade.deleteGrantLink();
  }

  onClose(): void {
    this.link.stop();
    super.onClose();
  }

  onOpen(): void {
    this.setTitle("Finish migration");
    const el = this.steps.page(
      "This deletes your old 1.1 copies from your public account data. First it copies in the last edits from devices still on 1.1 and checks that each note opens from your remote vault. A copy is deleted only after its note passes.",
    );
    el.createEl("p", {
      text: "Upgrade your other devices first. A device still on 1.1 moves its unchanged synced notes to the trash once their copies are gone, and keeps the ones it edited. Afterwards you can't go back to 1.1.",
    });
    el.createEl("p", {
      text: "This needs a one-time permission to delete them. If it isn't granted yet, your browser opens to approve it.",
      cls: "setting-item-description",
    });
    void this.upgrade
      .needsDeleteGrant()
      .then((needed) => {
        this.needsGrant = needed;
        if (needed) this.link.prefetch();
      })
      .catch(() => {});
    this.steps.footer(
      el,
      null,
      "Finish migration",
      async (button) => {
        button.setButtonText("Finishing…");
        const opening = this.needsGrant ? this.link.open(el.win) : null;
        void opening?.catch(() => {});
        const result = await this.upgrade.requestFinish();
        if (result) return this.finished(describeFinish(result));
        if (await (opening ?? this.link.open(el.win, false))) return this.approve();
        this.continueInBrowser();
      },
      true,
    );
  }

  private continueInBrowser(): void {
    const el = this.steps.page("Continue in your browser.");
    this.steps.footer(el, null, "Open sign-in page", async () => {
      this.link.openPending(el.win);
      this.approve();
    });
  }

  private approve(): void {
    this.finished(
      "Approve the permission in your browser. The deletion runs when you're back in Obsidian, and a notice reports the result.",
    );
  }

  private finished(text: string): void {
    closeButton(this.steps.page(text), () => this.close());
  }
}

function closeButton(el: HTMLElement, close: () => void): void {
  const row = el.createDiv({ cls: "modal-button-container" });
  row.createEl("button", { text: "Close", cls: "mod-cta" }).addEventListener("click", close);
}

function progressText({ phase, done, total }: MigrationProgress): string {
  const text = PHASE_TEXT[phase] ?? phase;
  return total > 0 ? `${text}: ${done.toLocaleString()} / ${total.toLocaleString()}` : `${text}…`;
}
