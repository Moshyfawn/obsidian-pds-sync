import { type App, Notice } from "obsidian";
import {
  changePassphrase,
  createVaultKey,
  issueRecovery,
  type KeyWrap,
  replaceWrap,
} from "../codec/wraps";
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

export type EncryptionAction = "passphrase" | "recovery" | "turnOn" | "turnOff";

const TITLES: Record<EncryptionAction, string> = {
  passphrase: "Change passphrase",
  recovery: "Re-issue recovery key",
  turnOn: "Turn on encryption",
  turnOff: "Turn off encryption",
};

export class EncryptionModal extends StepModal {
  constructor(
    app: App,
    private readonly host: EncryptionHost,
    private readonly action: EncryptionAction,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(TITLES[this.action]);
    if (this.action === "passphrase") this.passphrase();
    else if (this.action === "recovery") void this.recovery();
    else if (this.action === "turnOn") this.turnOn();
    else this.turnOff();
  }

  private passphrase(): void {
    this.steps.passwordStep(
      "Choose a new passphrase for new devices. Devices already connected keep syncing, and nothing is re-uploaded.",
      null,
      "Change passphrase",
      async (passphrase, button) => {
        button.setButtonText("Changing…");
        await this.host.rewrapVaultKey((wraps, vaultKey) =>
          changePassphrase(wraps, vaultKey, passphrase),
        );
        this.done("passphrase changed.");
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
      "Save your new recovery key. It won't be shown again. Once you replace it, the old recovery key stops working.",
      issued.recoveryCode,
      null,
      "Replace recovery key",
      async () => {
        await this.host.rewrapVaultKey(async (wraps) => replaceWrap(wraps, issued.wrap));
        this.done("recovery key replaced.");
      },
    );
  }

  private turnOn(): void {
    this.steps.passwordStep(
      "Choose a passphrase. Every file is re-uploaded encrypted, and your other devices ask for it once.",
      null,
      "Continue",
      async (passphrase, button) => {
        button.setButtonText("Creating key…");
        const { vaultKey, wraps, recoveryCode } = await createVaultKey(passphrase);
        this.steps.recoveryStep(
          "Save your recovery key. If you forget your passphrase, it's the only way back in. It won't be shown again.",
          recoveryCode,
          () => this.turnOn(),
          "Turn on encryption",
          async () => {
            await this.host.changeEncryption({ codec: "encrypting", vaultKey, wraps });
            this.done("encryption is on. Re-uploading every file encrypted.");
          },
        );
      },
    );
  }

  private turnOff(): void {
    const el = this.steps.page(
      "Every file is re-uploaded unencrypted, and your other devices switch over on their next sync.",
    );
    el.createEl("p", { text: PLAIN_WARNING, cls: "mod-warning" });
    this.steps.footer(el, null, "Turn off encryption", async () => {
      await this.host.changeEncryption({ codec: "plain" });
      this.done("encryption is off. Re-uploading every file unencrypted.");
    });
  }

  private done(message: string): void {
    new Notice(`PDS Sync: ${message}`);
    this.close();
  }
}
