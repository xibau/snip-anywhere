// Pure helpers for the text a snip turns into. No Obsidian imports, so they can be unit tested.

export type SnipFormat = "webp" | "png" | "jpeg";
export type SnipStorage = "inline" | "attachment";

export const MIME_TYPES: Record<SnipFormat, string> = {
	webp: "image/webp",
	png: "image/png",
	jpeg: "image/jpeg",
};

const EXTENSIONS: Record<SnipFormat, string> = {
	webp: "webp",
	png: "png",
	jpeg: "jpg",
};

/** An inline image's data, long enough that it's a snip rather than a tiny icon. */
const DATA_URI = /data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]{200,}/g;

export interface Span {
	from: number;
	to: number;
}

/** Where each long `data:image/…;base64,…` run sits in `text`. */
export function findDataUris(text: string): Span[] {
	const spans: Span[] = [];
	for (const match of text.matchAll(DATA_URI)) {
		spans.push({ from: match.index, to: match.index + match[0].length });
	}
	return spans;
}

/** The raw base64 payload after the comma in a data URI. */
export function base64Payload(dataUri: string): string {
	return dataUri.slice(dataUri.indexOf(",") + 1);
}

/** Decoded size of a data URI's base64 payload, in bytes. */
export function dataUriBytes(dataUri: string): number {
	const payload = base64Payload(dataUri);
	const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
	return Math.floor((payload.length * 3) / 4) - padding;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const MAX_FILENAME_BASE = 80;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Strips characters that aren't safe in filenames or Obsidian links, and trims to a sensible length. */
export function sanitizeFilename(name: string): string {
	let cleaned = name
		.replace(/[\u0000-\u001f/\\:*?"<>|#^[\]]+/g, " ")
		.replace(/\s+/g, " ")
		.replace(/^[.\s]+|[.\s]+$/g, "");
	if (cleaned.length > MAX_FILENAME_BASE) {
		cleaned = cleaned.slice(0, MAX_FILENAME_BASE).replace(/[.\s]+$/g, "");
	}
	if (!cleaned || WINDOWS_RESERVED.test(cleaned)) return "snip";
	return cleaned;
}

export type SnipNameSource = { name: string; page?: string } | { url: string; title: string };

/**
 * Base filename (without extension) derived from the snipped document and optional PDF page number,
 * e.g. `Concepts-Biology_p71`, `Source note`, `Cell (biology) - Wikipedia`, or `snip`.
 */
export function snipBaseName(source: SnipNameSource | null): string {
	if (!source) return "snip";
	if ("url" in source) {
		let label = source.title.trim();
		if (!label) {
			try {
				label = new URL(source.url).hostname || source.url;
			} catch {
				label = source.url;
			}
		}
		return sanitizeFilename(label);
	}
	const base = sanitizeFilename(source.name);
	const page = source.page?.trim();
	return page ? `${base}_p${page}` : base;
}

/** Vault path for an attachment snip; `index` 0 is `<base>.<ext>`, 1+ is `<base>_<index>.<ext>`. */
export function attachmentPath(dir: string, base: string, format: SnipFormat, index: number): string {
	const suffix = index > 0 ? `_${index}` : "";
	const filename = `${base}${suffix}.${EXTENSIONS[format]}`;
	return dir ? `${dir}/${filename}` : filename;
}

/** Ensures a generated Obsidian link is an embed (`!…`). */
export function asEmbed(link: string): string {
	return link.startsWith("!") ? link : `!${link}`;
}

/**
 * Turns a relative-path embed (such as `![[../attachments/snip.webp|420]]` or `![420](../snip.webp)`)
 * into a location-independent embed so pasting from the clipboard into a note in another folder works.
 * Non-relative embeds are returned unchanged.
 */
export function portableEmbed(embed: string, linktext: string, vaultPath: string, width: number): string {
	const isRelativeWiki = /^!\[\[\.\.?\//.test(embed);
	const isRelativeMd = /^!\[[^\]]*\]\(\.\.?\//.test(embed);
	if (!isRelativeWiki && !isRelativeMd) return embed;
	const px = Math.max(1, Math.round(width));
	if (isRelativeWiki) return `![[${linktext}|${px}]]`;
	const encoded = vaultPath
		.split("/")
		.map((part) => encodeURIComponent(part))
		.join("/")
		.replace(/\(/g, "%28")
		.replace(/\)/g, "%29");
	return `![${px}](${encoded})`;
}

/** Combines an embed line with an optional `Source:` line below it. */
export function snipBlock(embed: string, caption: string | null): string {
	return caption ? `${embed}\n${caption}` : embed;
}

/**
 * The embed for a snip, `![snip|420](data:…)`, shown at the width it had on screen, with the
 * source on the line below it.
 */
export function snipMarkdown(dataUri: string, width: number, caption: string | null): string {
	return snipBlock(`![snip|${Math.max(1, Math.round(width))}](${dataUri})`, caption);
}

/** A Markdown link to a web page, with the brackets in its title and the spaces and parentheses in its URL escaped. */
export function webLink(url: string, title: string): string {
	const text = (title.trim() || url).replace(/([[\]\\])/g, "\\$1");
	const target = url.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
	return `[${text}](${target})`;
}

/**
 * What to insert at a cursor so the snip sits on lines of its own: a line break first when there's
 * text before the cursor, and one after so whatever follows (or the next snip) starts a new line.
 */
export function onOwnLines(textBeforeCursor: string, snip: string): string {
	return `${textBeforeCursor.trim() ? "\n" : ""}${snip}\n`;
}

export interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

/** The index of the box that overlaps `region` the most, or -1 if none overlaps it. */
export function mostOverlapping(region: Box, boxes: Box[]): number {
	let best = -1;
	let bestArea = 0;
	boxes.forEach((box, i) => {
		const width = Math.min(region.right, box.right) - Math.max(region.left, box.left);
		const height = Math.min(region.bottom, box.bottom) - Math.max(region.top, box.top);
		const area = width > 0 && height > 0 ? width * height : 0;
		if (area > bestArea) {
			best = i;
			bestArea = area;
		}
	});
	return best;
}
