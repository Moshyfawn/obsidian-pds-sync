import type { BlobRef, Payload } from "../remote/remote";

export type FileKind = "markdown" | "canvas" | "base" | "attachment";

export type FileContent = { inline: Uint8Array } | { blob: BlobRef };

export interface FileState {
  path: string;
  kind: FileKind;
  parent: string | null;
  ancestors?: string[];
  content: FileContent;
}

export interface Tombstone {
  deleted: number;
  parent: string;
  ancestors?: string[];
}

export type RecordState = FileState | Tombstone;

export function isTombstone(state: object): state is Tombstone {
  return "deleted" in state;
}

export function blobsOf(state: RecordState): BlobRef[] {
  return !isTombstone(state) && "blob" in state.content ? [state.content.blob] : [];
}

export interface Codec {
  owns(payload: Payload): boolean;
  encode(rkey: string, state: RecordState): Promise<Payload>;
  decode(rkey: string, payload: Payload): Promise<RecordState>;
  sealBlob(rkey: string, data: Uint8Array): Promise<Uint8Array>;
  openBlob(rkey: string, data: Uint8Array): Promise<Uint8Array>;
}

export function fileKind(path: string): FileKind {
  const ext = path
    .slice(path.lastIndexOf("/") + 1)
    .split(".")
    .pop()
    ?.toLowerCase();
  if (ext === "md") return "markdown";
  if (ext === "canvas") return "canvas";
  if (ext === "base") return "base";
  return "attachment";
}
