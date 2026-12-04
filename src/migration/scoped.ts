import type { Vault, VaultFile } from "../vault/vault";

export function scopedVault(
  all: Vault,
  covers: (path: string, data: Uint8Array) => boolean,
): Vault {
  const empty = new Uint8Array();
  return {
    async list() {
      const files: VaultFile[] = [];
      for (const file of await all.list()) {
        if (covers(file.path, file.path.endsWith(".md") ? await all.read(file.path) : empty))
          files.push(file);
      }
      return files;
    },
    covers,
    allows: (path) => all.allows(path),
    exists: (path) => all.exists(path),
    read: (path) => all.read(path),
    write: (path, data) => all.write(path, data),
    trashFile: (path) => all.trashFile(path),
    rename: (from, to) => all.rename(from, to),
    watch: (listener) => all.watch(listener),
  };
}
