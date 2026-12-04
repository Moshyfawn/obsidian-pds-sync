export interface LegacyIndex {
  target: string;
  rkey: string;
  cid: string;
  uri: string;
  hash: string;
  syncedAt: string;
}

const KEY = {
  target: "pds_target",
  rkey: "pds_rkey",
  cid: "pds_cid",
  uri: "pds_uri",
  hash: "pds_hash",
  syncedAt: "pds_synced_at",
} as const;

export const INDEX_KEYS: readonly string[] = Object.values(KEY);

export function readIndex(frontmatter: Record<string, unknown> | undefined): LegacyIndex | null {
  if (!frontmatter) return null;
  const text = (key: string) => (typeof frontmatter[key] === "string" ? frontmatter[key] : "");
  const { rkey, cid, target } = {
    rkey: text(KEY.rkey),
    cid: text(KEY.cid),
    target: text(KEY.target),
  };
  if (!rkey || !cid || !target) return null;
  return {
    target,
    rkey,
    cid,
    uri: text(KEY.uri),
    hash: text(KEY.hash),
    syncedAt: text(KEY.syncedAt),
  };
}
