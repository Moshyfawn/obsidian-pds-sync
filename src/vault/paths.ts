export const CONFIG_DIR = ".obsidian";

export function safePath(path: string, configDir: string): boolean {
	if (path === "" || path.startsWith("/") || /[\\\0-\x1f]/.test(path) || /^[a-z]:/i.test(path)) return false;
	const segments = path.split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return false;
	return comparable(segments[0]) !== comparable(configDir);
}

function comparable(segment: string): string {
	return segment.normalize("NFC").toLowerCase().replace(/[. ]+$/, "");
}
