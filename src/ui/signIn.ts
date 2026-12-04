import { type App, Modal, Setting } from "obsidian";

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
          window.open(this.url);
          this.close();
        }),
    );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
