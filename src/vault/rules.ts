export type SyncMode = "vault" | "folders" | "property";

export interface SyncRules {
  mode: SyncMode;
  folders: string[];
  excludes: string[];
}

export const SYNC_PROPERTY = "atproto_sync";

export function syncedBy(rules: SyncRules, path: string, flagged: () => boolean): boolean {
  if (excludedBy(rules.excludes, path)) return false;
  if (rules.mode === "folders") return rules.folders.some((folder) => within(folder, path));
  if (rules.mode === "property") return path.endsWith(".md") && flagged();
  return true;
}

export function excludedBy(excludes: string[], path: string): boolean {
  return excludes.some((pattern) => compile(pattern)?.test(path));
}

function within(folder: string, path: string): boolean {
  const prefix = trimSlashes(folder);
  return prefix === "" || path.startsWith(`${prefix}/`);
}

export function syncFlagged(frontmatter: unknown): boolean {
  return (
    typeof frontmatter === "object" &&
    frontmatter !== null &&
    (frontmatter as Record<string, unknown>)[SYNC_PROPERTY] === true
  );
}

const compiled = new Map<string, RegExp | null>();

function compile(pattern: string): RegExp | null {
  let regex = compiled.get(pattern);
  if (regex !== undefined) return regex;
  const glob = trimSlashes(pattern.trim());
  if (glob === "") regex = null;
  else {
    const body = glob
      .split(/(\*\*|\*)/)
      .map((part) =>
        part === "**"
          ? ".*"
          : part === "*"
            ? "[^/]*"
            : part.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`),
      )
      .join("");
    const anywhere = !glob.includes("/") && glob.includes("*") ? "(?:.*/)?" : "";
    regex = new RegExp(`^${anywhere}${body}(?:/.*)?$`);
  }
  compiled.set(pattern, regex);
  return regex;
}

function trimSlashes(path: string): string {
  return path.replaceAll(/^\/+|\/+$/g, "");
}
