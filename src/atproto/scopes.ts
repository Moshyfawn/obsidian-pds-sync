export const CLIENT_ID = "https://obsidian-pds-sync.2877686.xyz/client-metadata.json";
export const REDIRECT_URI = "https://obsidian-pds-sync.2877686.xyz/callback.html";

export const VAULT_SPACE_TYPE = "xyz.2877686.obsidian-pds-sync.vault";
export const FILE_COLLECTION = "xyz.2877686.obsidian-pds-sync.file";
export const VAULT_META_COLLECTION = "xyz.2877686.obsidian-pds-sync.vaultMeta";

const SYNC = [
  "atproto",
  "include:xyz.2877686.obsidian-pds-sync.authSync",
  "blob?accept=application/octet-stream",
];

const PUBLISH = ["include:site.standard.authFull", "blob?accept=image/*&accept=text/*"];

export function scopeFor(opts: { publishing: boolean }): string {
  return (opts.publishing ? [...SYNC, ...PUBLISH] : SYNC).join(" ");
}

export function grantsPublishing(scope: string): boolean {
  const accepted = scope.split(" ").flatMap(blobAccepts);
  const accepts = (type: string) => accepted.some((a) => a === "*/*" || a === `${type}/*`);
  return (
    /\bsite\.standard\.(authFull|document)\b/.test(scope) && accepts("image") && accepts("text")
  );
}

function blobAccepts(token: string): string[] {
  if (token.startsWith("blob:"))
    return [decodeURIComponent(token.slice("blob:".length).split("?")[0])];
  if (token.startsWith("blob?"))
    return new URLSearchParams(token.slice("blob?".length)).getAll("accept");
  return [];
}
