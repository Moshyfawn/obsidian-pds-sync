export const FLAG_PRIVATE = "pds";
export const FLAG_PUBLIC = "pds_publish";
export const FLAG_PUBLIC_1_1_0 = "publish";

const TRUE_TEXT = new Set(["true", "yes", "on"]);

export function flagged(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return TRUE_TEXT.has(value.trim().toLowerCase());
  return false;
}
