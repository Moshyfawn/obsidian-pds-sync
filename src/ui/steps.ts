import { ButtonComponent, Modal, Notice, Setting } from "obsidian";
import { errorMessage } from "../util/errors";

const MIN_PASSWORD = 8;

export const PLAIN_WARNING =
  "Your hosting provider can read everything in this vault, including file names, but it isn't public.";

export interface StepAction {
  label: string;
  run: () => void;
}

export type StepBack = (() => void) | StepAction | null;

export class Steps {
  busy = false;
  private generation = 0;

  constructor(
    private readonly el: HTMLElement,
    readonly done: () => void,
    private readonly inPage = false,
  ) {}

  clear(): void {
    this.generation++;
    this.busy = false;
    this.el.empty();
  }

  trackPage(): () => boolean {
    const generation = this.generation;
    return () => generation === this.generation;
  }

  page(description: string | null): HTMLElement {
    this.generation++;
    this.el.empty();
    const el = this.el.createDiv();
    if (description) el.createEl("p", { text: description });
    return el;
  }

  footer(
    el: HTMLElement,
    back: StepBack,
    label: string,
    next: (button: ButtonComponent) => Promise<void>,
    destructive = false,
  ): ButtonComponent {
    const error = el.createDiv({ cls: "mod-warning" });
    const row = this.inPage
      ? new Setting(el).controlEl
      : el.createDiv({ cls: "modal-button-container" });
    const secondary =
      back === null
        ? { label: "Cancel", run: this.done }
        : typeof back === "function"
          ? { label: "Back", run: back }
          : back;
    new ButtonComponent(row).setButtonText(secondary.label).onClick(() => {
      if (!this.busy) secondary.run();
    });
    const confirm = new ButtonComponent(row).setButtonText(label).setCta();
    if (destructive) confirm.setDestructive();
    confirm.onClick(async () => {
      if (this.busy) return;
      this.busy = true;
      confirm.setDisabled(true);
      error.setText("");
      try {
        await next(confirm);
      } catch (err) {
        error.setText(errorMessage(err));
        confirm.setButtonText(label).setDisabled(false);
      } finally {
        this.busy = false;
      }
    });
    return confirm;
  }

  passwordStep(
    description: string,
    back: StepBack,
    label: string,
    next: (password: string, button: ButtonComponent) => Promise<void>,
  ): void {
    const el = this.page(description);
    let first = "";
    let second = "";
    new Setting(el).setName("Encryption password").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => (first = v));
    });
    new Setting(el).setName("Confirm password").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => (second = v));
    });
    this.footer(el, back, label, async (button) => {
      if (first.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
      if (first !== second) throw new Error("The passwords don't match.");
      await next(first, button);
    });
  }

  recoveryStep(
    description: string,
    recoveryCode: string,
    back: StepBack,
    label: string,
    commit: (button: ButtonComponent) => Promise<void>,
    destructive = false,
  ): void {
    const el = this.page(description);
    const key = new Setting(el).setName("Recovery key").addButton((b) =>
      b.setButtonText("Copy").onClick(async () => {
        await el.win.navigator.clipboard.writeText(recoveryCode);
        new Notice("Recovery key copied.");
      }),
    );
    key.descEl.createEl("code", { text: recoveryCode });
    let saved = false;
    new Setting(el).setName("I've saved my recovery key").addToggle((t) =>
      t.setValue(false).onChange((v) => {
        saved = v;
        button.setDisabled(!saved);
      }),
    );
    const button = this.footer(
      el,
      back,
      label,
      async (confirm) => {
        if (saved) await commit(confirm);
      },
      destructive,
    );
    button.setDisabled(true);
  }
}

export abstract class StepModal extends Modal {
  protected readonly steps = new Steps(this.contentEl, () => this.close());

  onClose(): void {
    this.steps.clear();
  }
}
