import type { BlobRef } from "../remote/remote";
import { type FileKind, type RecordState, isTombstone } from "./codec";

interface FileHeader {
  v: 1;
  path: string;
  kind: FileKind;
  parent: string | null;
  ancestors?: string[];
  blob?: BlobRef;
}

interface TombstoneHeader {
  v: 1;
  deleted: number;
  parent: string;
  ancestors?: string[];
}

const KINDS: ReadonlySet<FileKind> = new Set<FileKind>([
  "markdown",
  "canvas",
  "base",
  "attachment",
]);
const NEWLINE = 0x0a;
const MAX_ANCESTORS = 64;
export const ENVELOPE_START = 0x7b;

export function sealEnvelope(state: RecordState): Uint8Array {
  if (isTombstone(state)) {
    const header: TombstoneHeader = { v: 1, deleted: state.deleted, parent: state.parent };
    if (state.ancestors?.length) header.ancestors = state.ancestors;
    return new TextEncoder().encode(`${JSON.stringify(header)}\n`);
  }
  const header: FileHeader = { v: 1, path: state.path, kind: state.kind, parent: state.parent };
  if (state.ancestors?.length) header.ancestors = state.ancestors;
  if ("blob" in state.content) header.blob = state.content.blob;
  const head = new TextEncoder().encode(`${JSON.stringify(header)}\n`);
  const body = "inline" in state.content ? state.content.inline : new Uint8Array();
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

export function openEnvelope(bytes: Uint8Array): RecordState {
  const end = bytes.indexOf(NEWLINE);
  if (end < 0) throw new Error("Malformed envelope: no header");
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, end))) as Partial<
    FileHeader & TombstoneHeader
  >;
  if (header.v !== 1 || !validAncestors(header.ancestors))
    throw new Error("Malformed envelope header");
  const ancestors = header.ancestors ? { ancestors: header.ancestors } : {};
  if ("deleted" in header) {
    if (!Number.isFinite(header.deleted) || typeof header.parent !== "string") {
      throw new Error("Malformed tombstone header");
    }
    return { deleted: header.deleted as number, parent: header.parent, ...ancestors };
  }
  if (
    typeof header.path !== "string" ||
    !KINDS.has(header.kind as FileKind) ||
    (header.parent !== null && typeof header.parent !== "string")
  ) {
    throw new Error("Malformed envelope header");
  }
  const { path, kind, parent, blob } = header as FileHeader;
  return {
    path,
    kind,
    parent,
    ...ancestors,
    content: blob ? { blob } : { inline: bytes.slice(end + 1) },
  };
}

function validAncestors(ancestors: unknown): boolean {
  return (
    ancestors === undefined ||
    (Array.isArray(ancestors) &&
      ancestors.length <= MAX_ANCESTORS &&
      ancestors.every((a) => typeof a === "string"))
  );
}
