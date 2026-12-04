import { sha256Hex } from "../util/hash";
import { INDEX_KEYS } from "./legacyIndex";

export interface Yaml {
  parse(text: string): unknown;
  stringify(value: unknown): string;
}

export interface NoteParts {
  frontmatter: Record<string, unknown> | null;
  body: string;
}

const BLOCK = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

export function noteParts(text: string, yaml: Yaml): NoteParts {
  const match = BLOCK.exec(text);
  if (!match) return { frontmatter: null, body: text };
  let parsed: unknown;
  try {
    parsed = yaml.parse(match[1] ?? "");
  } catch {
    parsed = null;
  }
  const frontmatter =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  return { frontmatter, body: text.slice(match[0].length) };
}

export interface FrontmatterEdit {
  remove: string[];
  set: Record<string, unknown>;
  renames?: Record<string, string>;
}

export function editFrontmatter(text: string, edit: FrontmatterEdit): string {
  const match = BLOCK.exec(text);
  const eol = match?.[0].includes("\r\n") ? "\r\n" : "\n";
  const lines = match?.[1] ? match[1].split(/\r?\n/) : [];
  const remove = new Set(edit.remove);
  const setKeys = new Set(Object.keys(edit.set));
  const pending = new Map(Object.entries(edit.set));
  const renames = new Map(Object.entries(edit.renames ?? {}));
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let end = i + 1;
    while (end < lines.length && /^(?:[ \t]|- |-$)/.test(lines[end])) end++;
    const key = topLevelKey(lines[i]);
    const target = key === null ? null : pending.has(key) ? key : renames.get(key);
    if (key !== null && target !== undefined && target !== null && pending.has(target)) {
      out.push(`${target}: ${literal(pending.get(target))}`);
      pending.delete(target);
    } else if (key === null || (!remove.has(key) && !renames.has(key) && !setKeys.has(key))) {
      out.push(...lines.slice(i, end));
    }
    i = end - 1;
  }
  for (const [key, value] of pending) out.push(`${key}: ${literal(value)}`);
  const body = match ? text.slice(match[0].length) : text;
  if (out.length === 0) return match ? body : text;
  return `---${eol}${out.join(eol)}${eol}---${eol}${body}`;
}

function topLevelKey(line: string): string | null {
  const match = /^(?:"([^"]+)"|'([^']+)'|([^\s#'"\-:][^:]*?))[ \t]*:(?:[ \t]|$)/.exec(line);
  return match ? (match[1] ?? match[2] ?? match[3]) : null;
}

function literal(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

export function composeNote(
  frontmatter: Record<string, unknown>,
  body: string,
  yaml: Yaml,
): string {
  const text = yaml.stringify(frontmatter);
  return `---\n${text.endsWith("\n") ? text : `${text}\n`}---\n${body}`;
}

export async function legacyHash(
  target: string,
  frontmatter: Record<string, unknown>,
  title: string,
  markdown: string,
): Promise<string> {
  const user = { ...frontmatter };
  for (const key of INDEX_KEYS) delete user[key];
  const hash = await sha256Hex(`${target}\n${stableStringify(user)}\n${title}\n${markdown}`);
  return hash.slice(0, 16);
}

export function legacyTitle(frontmatter: Record<string, unknown>, path: string): string {
  const title = frontmatter.title;
  if (typeof title === "string" && title.trim()) return title.trim();
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}
