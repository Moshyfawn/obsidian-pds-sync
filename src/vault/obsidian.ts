import {
  type App,
  type EventRef,
  getFrontMatterInfo,
  normalizePath,
  parseYaml,
  type TAbstractFile,
  TFile,
  TFolder,
} from "obsidian";
import { safePath } from "./paths";
import { type SyncRules, syncedBy, syncFlagged } from "./rules";
import { type Vault, type VaultChange, type VaultFile, VanishedFile } from "./vault";

export class ObsidianVault implements Vault {
  constructor(
    private readonly app: App,
    private readonly rules: () => SyncRules,
  ) {}

  async list(): Promise<VaultFile[]> {
    return this.app.vault
      .getFiles()
      .filter((f) => this.syncs(f.path))
      .map((f) => ({ path: f.path, size: f.stat.size, mtime: f.stat.mtime }));
  }

  syncs(path: string): boolean {
    return this.inScope(path, () =>
      syncFlagged(this.app.metadataCache.getCache(path)?.frontmatter),
    );
  }

  covers(path: string, data: Uint8Array): boolean {
    return this.inScope(path, () => syncFlagged(frontmatterOf(data)));
  }

  allows(path: string): boolean {
    return safePath(path, this.app.vault.configDir);
  }

  async exists(path: string): Promise<boolean> {
    return this.app.vault.getAbstractFileByPath(path) !== null;
  }

  async read(path: string): Promise<Uint8Array> {
    const file = this.file(path);
    try {
      return new Uint8Array(await this.app.vault.readBinary(file));
    } catch (err) {
      if (!(await this.app.vault.adapter.exists(path))) throw new VanishedFile(path);
      throw err;
    }
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    this.guard(path);
    const bytes = new Uint8Array(data).buffer;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) return this.app.vault.modifyBinary(existing, bytes);
    if (existing) throw new Error(`A folder is in the way: ${path}`);
    await this.ensureParent(path);
    await this.app.vault.createBinary(path, bytes);
  }

  async trashFile(path: string): Promise<void> {
    // Typed void before 1.15.1; since then false means the file wasn't moved.
    const moved: unknown = await this.app.fileManager.trashFile(this.file(path));
    if (moved === false) throw new Error(`Couldn't move ${path} to the trash`);
  }

  async rename(from: string, to: string): Promise<void> {
    const file = this.file(from);
    this.guard(to);
    if (this.app.vault.getAbstractFileByPath(to)) throw new Error(`File already exists: ${to}`);
    await this.ensureParent(to);
    await this.app.vault.rename(file, to);
  }

  watch(listener: (change: VaultChange) => void): () => void {
    const inScope = (path: string) => this.inScope(path, () => true);
    const emit = (change: VaultChange) => {
      if (change.type !== "rename") {
        if (inScope(change.path)) listener(change);
      } else if (inScope(change.path) && inScope(change.oldPath)) listener(change);
      else if (inScope(change.path)) listener({ type: "create", path: change.path });
      else if (inScope(change.oldPath)) listener({ type: "delete", path: change.oldPath });
    };
    const { vault } = this.app;
    const refs: EventRef[] = [
      vault.on("create", (f) => {
        if (this.isVaultFile(f)) emit({ type: "create", path: f.path });
      }),
      vault.on("modify", (f) => {
        if (this.isVaultFile(f)) emit({ type: "modify", path: f.path });
      }),
      vault.on("delete", (f) => {
        if (f instanceof TFile) emit({ type: "delete", path: f.path });
      }),
      vault.on("rename", (f, oldPath) => {
        if (this.isVaultFile(f)) emit({ type: "rename", path: f.path, oldPath });
        else if (f instanceof TFolder) {
          for (const file of filesIn(f)) {
            emit({
              type: "rename",
              path: file.path,
              oldPath: oldPath + file.path.slice(f.path.length),
            });
          }
        }
      }),
    ];
    return () => {
      for (const ref of refs) vault.offref(ref);
    };
  }

  private inScope(path: string, flagged: () => boolean): boolean {
    return this.allows(path) && syncedBy(this.rules(), path, flagged);
  }

  private guard(path: string): void {
    if (!this.allows(path)) throw new Error(`Refusing to write outside the vault: ${path}`);
  }

  private isVaultFile(f: TAbstractFile): f is TFile {
    return f instanceof TFile && this.app.vault.getFileByPath(f.path) === f;
  }

  private file(path: string): TFile {
    const file = this.app.vault.getFileByPath(path);
    if (!file) throw new VanishedFile(path);
    return file;
  }

  private async ensureParent(path: string): Promise<void> {
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const folder = normalizePath(parts.slice(0, i).join("/"));
      const existing = this.app.vault.getAbstractFileByPath(folder);
      if (existing instanceof TFolder) continue;
      if (existing) throw new Error(`A file is in the way: ${folder}`);
      await this.app.vault.createFolder(folder);
    }
  }
}

function filesIn(folder: TFolder): TFile[] {
  return folder.children.flatMap((child) =>
    child instanceof TFile ? [child] : child instanceof TFolder ? filesIn(child) : [],
  );
}

function frontmatterOf(data: Uint8Array): unknown {
  const info = getFrontMatterInfo(new TextDecoder().decode(data));
  if (!info.exists) return null;
  try {
    return parseYaml(info.frontmatter);
  } catch {
    return null;
  }
}
