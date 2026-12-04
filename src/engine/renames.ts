import type { IndexEntry, IndexStore } from "../indexStore/indexStore";
import type { Vault } from "../vault/vault";

interface Move {
  from: string;
  to: string;
}

const key = (from: string, to: string) => `${from}\n${to}`;

export class RenameLog {
  private readonly moves: Move[] = [];
  private readonly own = new Set<string>();
  private readonly unwatch: () => void;

  constructor(private readonly vault: Vault) {
    this.unwatch = vault.watch((change) => {
      if (change.type !== "rename") return;
      if (this.own.delete(key(change.oldPath, change.path))) return;
      this.moves.push({ from: change.oldPath, to: change.path });
    });
  }

  async rename(from: string, to: string): Promise<void> {
    this.own.add(key(from, to));
    try {
      await this.vault.rename(from, to);
    } catch (error) {
      this.own.delete(key(from, to));
      throw error;
    }
  }

  async applyTo(index: IndexStore): Promise<void> {
    const moves = this.moves.splice(0);
    if (moves.length === 0) return;
    const entries = await index.entries();
    const moved = new Set<IndexEntry>();
    for (const { from, to } of moves) {
      const entry = entries.find((e) => e.path === from);
      if (!entry) continue;
      for (const gone of entries.filter((e) => e.path === to)) {
        gone.path = null;
        moved.add(gone);
      }
      entry.path = to;
      moved.add(entry);
    }
    for (const entry of moved) await index.put(entry);
  }

  dispose() {
    this.unwatch();
  }
}
