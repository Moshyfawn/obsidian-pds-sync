export const PHASES = [
  "signedIn",
  "spaceCreated",
  "reconciled",
  "mapped",
  "stripped",
  "pushed",
  "verified",
  "deleted",
] as const;

export type Phase = (typeof PHASES)[number];

export type Scope = "flagged" | "vault";

export interface MigrationState {
  phase: Phase;
  did: string;
  space: string;
  scope: Scope | null;
  quietSince?: string;
  finishRequested?: boolean;
}

export type LegacyTarget = "e2ee-pds" | "standard-site";

export interface MappedNote {
  target: LegacyTarget;
  rkey: string;
  path: string;
  cid: string;
  hash: string;
  publishedAt: string | null;
  url: string | null;
  noteId: string | null;
  local: string | null;
  copy: string | null;
  copyId: string | null;
  seen?: { published: string | null; note: string | null };
}

export interface MigrationStore {
  state(): Promise<MigrationState | null>;
  setState(state: MigrationState): Promise<void>;
  mapped(): Promise<MappedNote[]>;
  map(note: MappedNote): Promise<void>;
}

export function reached(state: MigrationState | null, phase: Phase): boolean {
  return state !== null && PHASES.indexOf(state.phase) >= PHASES.indexOf(phase);
}

export class MemoryMigrationStore implements MigrationStore {
  private saved: MigrationState | null = null;
  private readonly rows = new Map<string, MappedNote>();

  async state(): Promise<MigrationState | null> {
    return this.saved && { ...this.saved };
  }

  async setState(state: MigrationState): Promise<void> {
    this.saved = { ...state };
  }

  async mapped(): Promise<MappedNote[]> {
    return [...this.rows.values()].map((row) => ({ ...row }));
  }

  async map(note: MappedNote): Promise<void> {
    this.rows.set(`${note.target}/${note.rkey}`, { ...note });
  }
}
