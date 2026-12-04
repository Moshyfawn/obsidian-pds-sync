export interface Base {
  path: string;
  hash: string;
  record?: string;
  lineage?: string[];
}

export interface IndexEntry {
  rkey: string;
  path: string | null;
  base: Base | null;
  excluded?: boolean;
  prior?: Base;
  deleted?: true;
  deletedAt?: string;
}

export interface Content {
  hash: string;
  data: Uint8Array;
}

export interface Cursor {
  rev: string;
  listedAt: number;
  unreadable?: string[];
}

export interface IndexStore {
  entries(): Promise<IndexEntry[]>;
  content(rkey: string, hash: string): Promise<Uint8Array | null>;
  put(entry: IndexEntry, contents?: Content[]): Promise<void>;
  delete(rkey: string): Promise<void>;
  cursor(): Promise<Cursor | null>;
  setCursor(cursor: Cursor): Promise<void>;
}

export function keptContents(entry: IndexEntry, contents: Content[]): Content[] {
  const named = new Set([entry.base?.hash, entry.prior?.hash]);
  const kept = new Map<string, Content>();
  for (const content of contents) if (named.has(content.hash)) kept.set(content.hash, content);
  return [...kept.values()];
}
