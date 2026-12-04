import type { App } from "obsidian";

export function readSecret(app: App, id: string): string {
  return app.secretStorage.getSecret(id) ?? "";
}

export function writeSecret(app: App, id: string, value: string): void {
  app.secretStorage.setSecret(id, value);
}

export function vaultKeySecretId(vaultId: string): string {
  return `pds-sync-${vaultId}-key`;
}
