import { safePath } from "./paths";
import { type Vault, type VaultChange, type VaultFile, VanishedFile } from "./vault";

export class MemoryVault implements Vault {
  private readonly files = new Map<string, Uint8Array>();
  private readonly mtimes = new Map<string, number>();
  private clock = 0;
  private readonly listeners = new Set<(change: VaultChange) => void>();

  constructor(
    private readonly rules: (path: string, data: Uint8Array) => boolean = () => true,
    private readonly configDir = "",
  ) {}

  async list(): Promise<VaultFile[]> {
    return [...this.files]
      .filter(([path, data]) => this.rules(path, data))
      .map(([path, data]) => ({ path, size: data.length, mtime: this.mtimes.get(path) ?? 0 }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  covers(path: string, data: Uint8Array): boolean {
    return this.rules(path, data);
  }

  allows(path: string): boolean {
    return safePath(path, this.configDir);
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async read(path: string): Promise<Uint8Array> {
    return this.file(path).slice();
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    this.guard(path);
    const type = this.files.has(path) ? "modify" : "create";
    this.files.set(path, data.slice());
    this.mtimes.set(path, ++this.clock);
    this.emit({ type, path });
  }

  async trashFile(path: string): Promise<void> {
    this.file(path);
    this.files.delete(path);
    this.mtimes.delete(path);
    this.emit({ type: "delete", path });
  }

  async rename(from: string, to: string): Promise<void> {
    const data = this.file(from);
    this.guard(to);
    if (this.files.has(to)) throw new Error(`File already exists: ${to}`);
    this.files.delete(from);
    this.files.set(to, data);
    this.mtimes.set(to, this.mtimes.get(from) ?? 0);
    this.mtimes.delete(from);
    this.emit({ type: "rename", path: to, oldPath: from });
  }

  watch(listener: (change: VaultChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private guard(path: string) {
    if (!this.allows(path)) throw new Error(`Refusing to write outside the vault: ${path}`);
  }

  private file(path: string): Uint8Array {
    const data = this.files.get(path);
    if (!data) throw new VanishedFile(path);
    return data;
  }

  private emit(change: VaultChange) {
    for (const listener of this.listeners) listener(change);
  }
}
