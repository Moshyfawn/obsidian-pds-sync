import { type App, Setting } from "obsidian";
import { StepModal } from "../ui/steps";
import type { MigrationProgress } from "./migrate";
import { reached, type Phase, type Scope } from "./store";
import { QUIET_DAYS } from "./bridge";
import { describeFinish, type LegacyUpgrade, type VaultChoice } from "./upgrade";
import { errorMessage } from "../util/errors";

const PHASE_TEXT: Partial<Record<Phase, string>> = {
  reconciled: "Bringing in edits from your other devices",
  mapped: "Recording which notes were synced",
  stripped: "Tidying note properties",
  pushed: "Copying notes into your vault space",
};

export class UpgradeWizard extends StepModal {
  private unsubscribe: (() => void) | null = null;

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
    super.onClose();
  }

  private intro(): void {
    const el = this.page(
      "PDS Sync 2.0 moves your private notes out of your public repo and into a private atproto space on your PDS, encrypted with your passphrase.",
    );
    el.createEl("p", {
      text: "Nothing is deleted now. Your old records stay on your PDS, so devices still on 1.1.x keep working, and you can go back to 1.1.x.",
    });
    this.footer(el, null, "Continue", () => this.route());
  }

  private async route(): Promise<void> {
    if (!this.upgrade.client.isLoggedIn) return this.signIn();
    await this.upgrade.signedIn();
    const state = await this.upgrade.state();
    if (!reached(state, "spaceCreated")) return this.passphrase();
    if (!state?.scope) return this.chooseScope();
    return this.progress(null);
  }

  private signIn(): void {
    const el = this.page(
      "2.0 signs in with OAuth through your browser. App passwords are no longer supported.",
    );
    let handle = this.upgrade.identifier;
    new Setting(el).setName("Handle").addText((t) =>
      t
        .setPlaceholder("you.bsky.social")
        .setValue(handle)
        .onChange((v) => (handle = v)),
    );
    this.unsubscribe?.();
    this.unsubscribe = this.upgrade.client.onStateChange((state) => {
      if (state === "signedIn") void this.route();
    });
    this.footer(
      el,
      () => this.intro(),
      "Sign in",
      async (button) => {
        if (!handle.trim()) throw new Error("Enter your handle.");
        await this.upgrade.signIn(handle);
        button.setText("Waiting for your browser…");
      },
    );
  }

  private passphrase(): void {
    const el = this.page(
      "Confirm the passphrase your notes are encrypted with. It keeps protecting them in 2.0, so there's nothing new to learn.",
    );
    let passphrase = this.upgrade.storedPassphrase();
    new Setting(el).setName("Passphrase").addText((t) => {
      t.inputEl.type = "password";
      t.setValue(passphrase).onChange((v) => (passphrase = v));
    });
    this.footer(el, null, "Continue", async (button) => {
      if (!passphrase) throw new Error("Enter your passphrase.");
      button.setText("Checking…");
      const choice = await this.upgrade.unlock(passphrase);
      if (choice.kind === "new") return this.recovery(choice);
      await this.upgrade.createSpace(choice);
      this.chooseScope(
        "This account already has a vault from another device, so this device joins it.",
      );
    });
  }

  private recovery(choice: Extract<VaultChoice, { kind: "new" }>): void {
    this.recoveryStep(
      "New in 2.0: a recovery key. If you forget your passphrase, it's the only way back in. It won't be shown again.",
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
    const el = this.page("What should sync? 1.1.x synced only the notes you flagged.");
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
    this.footer(el, null, "Continue", async () => void this.review(scope));
  }

  private async review(scope: Scope): Promise<void> {
    const el = this.page("Counting your notes…");
    let plan: Awaited<ReturnType<LegacyUpgrade["plan"]>>;
    try {
      plan = await this.upgrade.plan(scope);
    } catch (err) {
      el.setText(`Couldn't read your notes: ${errorMessage(err)}`);
      el.addClass("mod-warning");
      this.footer(
        el,
        () => this.chooseScope(),
        "Try again",
        () => this.review(scope),
      );
      return;
    }
    el.empty();
    el.createEl("p", {
      text: `${count(plan.copied, "note")} copied, ${count(plan.relinked, "published post")} re-linked, 0 deleted.`,
    });
    const details = el.createEl("ul");
    if (plan.restored) {
      const queued = plan.pending
        ? `, including ones you deleted here (${plan.pending} queued for deletion)`
        : "";
      details.createEl("li", {
        text: `${count(plan.restored, "note")} only on your PDS come back${queued}.`,
      });
    }
    if (plan.conflicts) {
      details.createEl("li", {
        text: `${count(plan.conflicts, "note")} changed both here and elsewhere get a conflict copy.`,
      });
    }
    if (plan.unreadable) {
      details.createEl("li", {
        text: `${count(plan.unreadable, "record")} couldn't be decrypted with this passphrase and stay as they are.`,
        cls: "mod-warning",
      });
    }
    details.createEl("li", {
      text: "Published posts keep their links and are re-rendered, without %%comments%%.",
    });
    this.footer(
      el,
      () => this.chooseScope(),
      "Start",
      async () => void this.progress(scope),
    );
  }

  private async progress(scope: Scope | null): Promise<void> {
    const el = this.page(
      "Upgrading. You can close this window; reopen it from PDS Sync settings to check on it.",
    );
    const status = el.createEl("p");
    try {
      await this.upgrade.start(scope, (progress) => status.setText(progressText(progress)));
    } catch (err) {
      status.setText(
        `The upgrade stopped: ${errorMessage(err)}. Nothing was lost; it picks up where it left off.`,
      );
      status.addClass("mod-warning");
      this.footer(el, null, "Try again", async () => void this.progress(null));
      return;
    }
    this.done();
  }

  private done(): void {
    const el = this.page("Done. Your notes now sync through your vault space.");
    el.createEl("p", {
      text: "Your 1.1.x records are still on your PDS and nothing was deleted, so upgrade your other devices whenever you like. Until then, edits made on a device still on 1.1.x are copied into your vault space.",
    });
    el.createEl("p", {
      text: `Your old records are deleted once no device has written to them for ${QUIET_DAYS} days, or sooner with Finish migration in PDS Sync settings. Each one is deleted only after its note is checked in your vault space.`,
    });
    closeButton(el, () => this.close());
  }
}

export class FinishMigrationModal extends StepModal {
  constructor(
    app: App,
    private readonly upgrade: LegacyUpgrade,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Finish migration");
    const el = this.page(
      "This deletes your old 1.1.x records from your public repo. First it copies in the last edits from devices still on 1.1.x and checks that each note opens from your vault space. A record is deleted only after its note passes.",
    );
    el.createEl("p", {
      text: "Upgrade your other devices first. A device still on 1.1.x moves its unchanged synced notes to the trash once their records are gone, and keeps the ones it edited. Afterwards you can't go back to 1.1.x.",
    });
    el.createEl("p", {
      text: "Deleting needs a one-time permission to remove PDS Sync's old records from your public repo. If it isn't granted yet, your browser opens to approve it.",
      cls: "setting-item-description",
    });
    this.footer(el, null, "Finish migration", async (button) => {
      button.setText("Finishing…");
      const result = await this.upgrade.requestFinish();
      const done = this.page(
        result
          ? describeFinish(result)
          : "Approve the permission in your browser. The deletion runs when you're back in Obsidian, and a notice reports the result.",
      );
      closeButton(done, () => this.close());
    });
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

function count(n: number, noun: string): string {
  return `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;
}
