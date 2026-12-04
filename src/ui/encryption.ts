import { type App, ConfirmationModal, Notice } from "obsidian";
import {
  changePassphrase,
  createVaultKey,
  issueRecovery,
  type KeyWrap,
  replaceWrap,
} from "../codec/wraps";
import { errorMessage } from "../util/errors";
import { PLAIN_WARNING, StepModal } from "./steps";

export type EncryptionChange =
  | { codec: "plain" }
  | { codec: "encrypting"; vaultKey: Uint8Array; wraps: KeyWrap[] };

export interface EncryptionHost {
  vaultKey(): Uint8Array | null;
  rewrapVaultKey(
    edit: (wraps: KeyWrap[], vaultKey: Uint8Array) => Promise<KeyWrap[]>,
  ): Promise<void>;
  changeEncryption(change: EncryptionChange): Promise<void>;
}

export type EncryptionAction = "password" | "recovery" | "turnOn" | "turnOff";

export function openEncryption(app: App, host: EncryptionHost, action: EncryptionAction): void {
  if (action === "turnOff") new TurnOffModal(app, host).open();
  else new EncryptionModal(app, host, action).open();
}

const TITLES: Record<Exclude<EncryptionAction, "turnOff">, string> = {
  password: "Change encryption password",
  recovery: "Create new recovery key",
  turnOn: "Turn on end-to-end encryption",
};

class EncryptionModal extends StepModal {
  constructor(
    app: App,
    private readonly host: EncryptionHost,
    private readonly action: Exclude<EncryptionAction, "turnOff">,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(TITLES[this.action]);
    if (this.action === "password") this.password();
    else if (this.action === "recovery") void this.recovery();
    else this.turnOn();
  }

  private password(): void {
    this.steps.passwordStep(
      "Choose a new encryption password. Connected devices keep syncing.",
      null,
      "Save",
      async (password, button) => {
        button.setButtonText("Saving…");
        await this.host.rewrapVaultKey((wraps, vaultKey) =>
          changePassphrase(wraps, vaultKey, password),
        );
        this.done("Encryption password changed.");
      },
    );
  }

  private async recovery(): Promise<void> {
    const vaultKey = this.host.vaultKey();
    if (!vaultKey) {
      this.steps.page("Unlock this vault first.");
      return;
    }
    const issued = await issueRecovery(vaultKey);
    this.steps.recoveryStep(
      "Save your new recovery key. It won't be shown again, and the old one stops working once you replace it.",
      issued.recoveryCode,
      null,
      "Replace recovery key",
      async () => {
        await this.host.rewrapVaultKey(async (wraps) => replaceWrap(wraps, issued.wrap));
        this.done("Recovery key replaced. The old one no longer works.");
      },
      true,
    );
  }

  private turnOn(): void {
    this.steps.passwordStep(
      "Choose an encryption password. Every file is re-uploaded encrypted, and your other devices ask for it once.",
      null,
      "Continue",
      async (password, button) => {
        button.setButtonText("Creating…");
        const { vaultKey, wraps, recoveryCode } = await createVaultKey(password);
        this.steps.recoveryStep(
          "Save your recovery key. If you forget your encryption password, it's the only way back in. It won't be shown again.",
          recoveryCode,
          () => this.turnOn(),
          "Turn on encryption",
          async () => {
            await this.host.changeEncryption({ codec: "encrypting", vaultKey, wraps });
            this.done("End-to-end encryption is on. Re-uploading your files…");
          },
        );
      },
    );
  }

  private done(message: string): void {
    new Notice(message);
    this.close();
  }
}

class TurnOffModal extends ConfirmationModal {
  constructor(app: App, host: EncryptionHost) {
    super(app);
    this.setTitle("Turn off end-to-end encryption");
    this.contentEl.createEl("p", {
      text: "Every file is re-uploaded unencrypted, and your other devices switch over on their next sync.",
    });
    this.contentEl.createEl("p", { text: PLAIN_WARNING });
    const error = this.contentEl.createDiv({ cls: "mod-warning" });
    this.addButton((b) =>
      b
        .setButtonText("Turn off encryption")
        .setDestructive()
        .setCta()
        .onClick(async () => {
          b.setDisabled(true);
          error.setText("");
          try {
            await host.changeEncryption({ codec: "plain" });
          } catch (err) {
            error.setText(errorMessage(err));
            b.setDisabled(false);
            return true;
          }
          new Notice("End-to-end encryption is off. Re-uploading your files…");
          return false;
        }),
    );
    this.addCancelButton();
  }
}
