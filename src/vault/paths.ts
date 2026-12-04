export function safePath(path: string, configDir: string): boolean {
  if (path === "" || path.startsWith("/") || /^[a-z]:/i.test(path)) return false;
  if ([...path].some((char) => char === "\\" || char < " ")) return false;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return false;
  return comparable(segments[0]) !== comparable(configDir);
}

function comparable(segment: string): string {
  return segment
    .normalize("NFC")
    .toLowerCase()
    .replace(/[. ]+$/, "");
}
