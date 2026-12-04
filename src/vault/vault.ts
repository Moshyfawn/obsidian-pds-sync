export interface VaultFile {
  path: string;
  size: number;
  mtime: number;
}

export type VaultChange =
  | { type: "create" | "modify" | "delete"; path: string }
  | { type: "rename"; path: string; oldPath: string };

export interface Vault {
  list(): Promise<VaultFile[]>;
  covers(path: string, data: Uint8Array): boolean;
  allows(path: string): boolean;
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  trashFile(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  watch(listener: (change: VaultChange) => void): () => void;
}

export class VanishedFile extends Error {
  constructor(readonly path: string) {
    super(`${path} is no longer in the vault`);
  }
}
