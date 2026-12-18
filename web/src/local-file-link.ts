import type { PreviewTarget } from "./file-preview-bridge";

// Markdown encodes backslashes and Unicode before calling urlTransform.
// Parse as a path, never as a page URL or a shell command.
export function localFileLink(href: string): PreviewTarget | null {
	const mention = href.startsWith("pi-file://");
	const file = /^file:/i.test(href);
	let raw = mention ? href.slice("pi-file://".length) : href;
	if (file) {
		raw = raw.replace(/^file:(?:\/\/(?:localhost)?(?=\/|[a-z]:[\\/]))?/i, "");
	}
	const location = /(?:#L(\d+)(?:C\d+)?(?:-L?\d+)?|:(\d+)(?::\d+)?)$/i.exec(raw);
	if (location) raw = raw.slice(0, location.index);
	if (!raw || /[?#]/.test(raw)) return null;
	try {
		raw = decodeURIComponent(raw);
	} catch {
		return null;
	}
	raw = raw.replaceAll("\\", "/").replace(/^\/([a-z]:\/)/i, "$1");
	if (/^(?:\/\/|\/(?:api|ws|plugins|themes)\/)/i.test(raw) || /[\u0000-\u001f]/.test(raw)) return null;
	const drive = /^[a-z]:\//i.test(raw);
	const root = drive ? raw.slice(0, 3) : raw.startsWith("/") ? "/" : "";
	const rest = raw.slice(root.length);
	if (rest.includes(":") || !rest || rest.endsWith("/")) return null;
	const parts: string[] = [];
	for (const part of rest.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (!parts.pop()) return null;
		} else parts.push(part);
	}
	const name = parts.at(-1);
	if (
		!name ||
		(!mention && !file && !drive && !/\.[\w-]+$/.test(name) && !/^(?:Makefile|Dockerfile|LICENSE|README)$/i.test(name))
	)
		return null;
	const line = Number(location?.[1] ?? location?.[2]);
	return { path: root + parts.join("/"), name, ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}) };
}

// Allow unescaped spaces in pasted Windows Markdown destinations only.
export function quoteWindowsLinks(text: string) {
	if (!text.includes("](")) return text;
	return text.replace(/(\]\()((?:file:\/{3}|\/?[a-z]:[\\/])[^()\r\n<>"]+)\)/gi, (match, start: string, path: string) =>
		!path.includes(" ") || /\s'[^']+'$/.test(path) ? match : start + "<" + path + ">)",
	);
}
