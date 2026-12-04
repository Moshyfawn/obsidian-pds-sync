import { ButtonComponent, Modal, Notice, Setting } from "obsidian";
import { errorMessage } from "../util/errors";

const MIN_PASSPHRASE = 8;

export const PLAIN_WARNING =
  "Your PDS host (its operator, and anyone with access to its servers or backups) can read every note, attachment, file name and folder in this vault. Other people can't: the vault space and its attachments aren't public.";

export abstract class StepModal extends Modal {
  protected busy = false;

  onClose(): void {
    this.contentEl.empty();
  }

  protected page(description: string): HTMLElement {
    this.contentEl.empty();
    const el = this.contentEl.createDiv();
    el.createEl("p", { text: description });
    return el;
  }

  protected footer(
    el: HTMLElement,
    back: (() => void) | null,
    label: string,
    next: (button: HTMLButtonElement) => Promise<void>,
    destructive = false,
  ): HTMLButtonElement {
    const error = el.createDiv({ cls: "mod-warning" });
    const row = el.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { text: back ? "Back" : "Cancel" }).addEventListener("click", () => {
      if (this.busy) return;
      if (back) back();
      else this.close();
    });
    const confirm = new ButtonComponent(row).setButtonText(label).setCta();
    if (destructive) confirm.setDestructive();
    const button = confirm.buttonEl;
    const advance = async () => {
      if (this.busy) return;
      this.busy = true;
      button.disabled = true;
      error.setText("");
      try {
        await next(button);
      } catch (err) {
        error.setText(errorMessage(err));
        button.setText(label);
        button.disabled = false;
      } finally {
        this.busy = false;
      }
    };
    button.addEventListener("click", () => void advance());
    return button;
  }

  protected passphraseStep(
    description: string,
    back: (() => void) | null,
    label: string,
    next: (passphrase: string, button: HTMLButtonElement) => Promise<void>,
  ): void {
    const el = this.page(description);
    let first = "";
    let second = "";
    new Setting(el).setName("Passphrase").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => (first = v));
    });
    new Setting(el).setName("Confirm passphrase").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => (second = v));
    });
    this.footer(el, back, label, async (button) => {
      if (first.length < MIN_PASSPHRASE)
        throw new Error(`Use at least ${MIN_PASSPHRASE} characters.`);
      if (first !== second) throw new Error("The passphrases don't match.");
      await next(first, button);
    });
  }

  protected recoveryStep(
    description: string,
    recoveryCode: string,
    back: (() => void) | null,
    label: string,
    commit: () => Promise<void>,
  ): void {
    const el = this.page(description);
    el.createEl("pre", { text: recoveryCode });
    let saved = false;
    new Setting(el)
      .addButton((b) =>
        b.setButtonText("Copy").onClick(async () => {
          await navigator.clipboard.writeText(recoveryCode);
          new Notice("PDS Sync: recovery key copied.");
        }),
      )
      .addToggle((t) =>
        t.setValue(false).onChange((v) => {
          saved = v;
          button.disabled = !saved;
        }),
      )
      .setName("I saved it");
    const button = this.footer(el, back, label, async () => {
      if (saved) await commit();
    });
    button.disabled = true;
  }
}
