import { diff3Merge } from "node-diff3";
import { splitLines } from "../util/lines";

export function mergeLines(
  base: Uint8Array,
  local: Uint8Array,
  remote: Uint8Array,
): Uint8Array | null {
  const regions = diff3Merge(lines(local), lines(base), lines(remote));
  if (regions.some((region) => region.conflict)) return null;
  return new TextEncoder().encode(regions.flatMap((region) => region.ok ?? []).join(""));
}

function lines(data: Uint8Array): string[] {
  return splitLines(new TextDecoder().decode(data));
}

export function conflictCopyPath(
  path: string,
  device: string,
  date: Date,
  taken: Set<string>,
): string {
  const [stem, ext] = splitExtension(path);
  const label = `${stem} (Conflicted copy ${device.replaceAll(/[\\/:*?"<>|]/g, "-")} ${localMinute(date)})`;
  return availablePath(`${label}${ext}`, taken);
}

export function isConflictCopy(path: string): boolean {
  return / \((?:Conflicted copy [^/]+ \d{12}|conflict [^/]+ \d{4}-\d{2}-\d{2})\)(?: \d+)?(?:\.[^./]*)?$/.test(
    path,
  );
}

export function availablePath(path: string, taken: Pick<ReadonlySet<string>, "has">): string {
  const [stem, ext] = splitExtension(path);
  let candidate = path;
  for (let n = 2; taken.has(candidate); n++) candidate = `${stem} ${n}${ext}`;
  return candidate;
}

function splitExtension(path: string): [string, string] {
  const nameStart = path.lastIndexOf("/") + 1;
  const dot = path.lastIndexOf(".");
  return dot > nameStart ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
}

function localMinute(date: Date): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}`;
}
