import { describe, expect, it } from "vitest";
import {
	asEmbed,
	attachmentPath,
	base64Payload,
	dataUriBytes,
	findDataUris,
	formatBytes,
	mostOverlapping,
	onOwnLines,
	portableEmbed,
	sanitizeFilename,
	snipBaseName,
	snipBlock,
	snipMarkdown,
	webLink,
} from "../src/format";

const payload = "A".repeat(400);
const uri = `data:image/webp;base64,${payload}`;

describe("findDataUris", () => {
	it("finds long image data inside an embed", () => {
		const text = `before ![snip|420](${uri}) after`;
		expect(findDataUris(text)).toEqual([{ from: 19, to: 19 + uri.length }]);
	});

	it("finds several on one line", () => {
		expect(findDataUris(`![](${uri}) ![](${uri})`)).toHaveLength(2);
	});

	it("ignores short data URIs and other text", () => {
		expect(findDataUris("![](data:image/png;base64,iVBORw0KGgo=) data:text/plain;base64,QUJD")).toEqual([]);
	});
});

describe("dataUriBytes", () => {
	it("decodes the payload length, minus padding", () => {
		expect(dataUriBytes("data:image/png;base64,QUJD")).toBe(3);
		expect(dataUriBytes("data:image/png;base64,QUI=")).toBe(2);
		expect(dataUriBytes("data:image/png;base64,QQ==")).toBe(1);
	});
});

describe("formatBytes", () => {
	it("picks a unit", () => {
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(84 * 1024 + 100)).toBe("84 KB");
		expect(formatBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
	});
});

describe("snipMarkdown", () => {
	it("sizes the embed to its on-screen width and adds the caption below", () => {
		expect(snipMarkdown(uri, 419.6, "Source: [[book.pdf#page=71]]")).toBe(
			`![snip|420](${uri})\nSource: [[book.pdf#page=71]]`,
		);
	});

	it("leaves the caption out when there isn't one", () => {
		expect(snipMarkdown(uri, 10, null)).toBe(`![snip|10](${uri})`);
	});
});

describe("webLink", () => {
	it("escapes brackets in the title and spaces and parentheses in the URL", () => {
		expect(webLink("https://en.wikipedia.org/wiki/Cell_(biology)", "Cell [biology]")).toBe(
			"[Cell \\[biology\\]](https://en.wikipedia.org/wiki/Cell_%28biology%29)",
		);
		expect(webLink("https://example.com/a b", "")).toBe("[https://example.com/a b](https://example.com/a%20b)");
	});
});

describe("onOwnLines", () => {
	it("starts a new line after existing text and ends with a line break", () => {
		expect(onOwnLines("Some text", "SNIP")).toBe("\nSNIP\n");
		expect(onOwnLines("   ", "SNIP")).toBe("SNIP\n");
		expect(onOwnLines("", "SNIP")).toBe("SNIP\n");
	});
});

describe("mostOverlapping", () => {
	const pages = [
		{ left: 0, top: 0, right: 100, bottom: 100 },
		{ left: 0, top: 110, right: 100, bottom: 210 },
	];

	it("picks the box covering most of the region", () => {
		expect(mostOverlapping({ left: 10, top: 90, right: 50, bottom: 150 }, pages)).toBe(1);
		expect(mostOverlapping({ left: 10, top: 20, right: 50, bottom: 105 }, pages)).toBe(0);
	});

	it("returns -1 when nothing overlaps", () => {
		expect(mostOverlapping({ left: 200, top: 0, right: 300, bottom: 50 }, pages)).toBe(-1);
	});
});

describe("base64Payload", () => {
	it("strips the data URI prefix", () => {
		expect(base64Payload("data:image/webp;base64,QUJD")).toBe("QUJD");
	});
});

describe("sanitizeFilename", () => {
	it("strips invalid filename and link characters and trims spaces and dots", () => {
		expect(sanitizeFilename("  Cell: [biology] / #1?  ")).toBe("Cell biology 1");
		expect(sanitizeFilename("...hidden...")).toBe("hidden");
		expect(sanitizeFilename("CON")).toBe("snip");
		expect(sanitizeFilename("///")).toBe("snip");
	});

	it("truncates long titles cleanly", () => {
		const long = "a".repeat(100);
		expect(sanitizeFilename(long)).toHaveLength(80);
	});
});

describe("snipBaseName", () => {
	it("names PDFs with document name and page number", () => {
		expect(snipBaseName({ name: "Concepts-Biology", page: "71" })).toBe("Concepts-Biology_p71");
	});

	it("names notes and other files after the document", () => {
		expect(snipBaseName({ name: "Source note" })).toBe("Source note");
	});

	it("names web snips after the page title or hostname fallback", () => {
		expect(snipBaseName({ url: "https://en.wikipedia.org/wiki/Cell", title: "Cell - Wikipedia" })).toBe(
			"Cell - Wikipedia",
		);
		expect(snipBaseName({ url: "https://en.wikipedia.org/wiki/Cell", title: "   " })).toBe("en.wikipedia.org");
	});

	it("falls back to snip when there is no source", () => {
		expect(snipBaseName(null)).toBe("snip");
	});
});

describe("attachmentPath", () => {
	it("appends _1, _2 for multiples and maps jpeg to .jpg", () => {
		expect(attachmentPath("attachments", "Concepts-Biology_p71", "webp", 0)).toBe(
			"attachments/Concepts-Biology_p71.webp",
		);
		expect(attachmentPath("attachments", "Concepts-Biology_p71", "webp", 1)).toBe(
			"attachments/Concepts-Biology_p71_1.webp",
		);
		expect(attachmentPath("attachments", "Concepts-Biology_p71", "png", 2)).toBe(
			"attachments/Concepts-Biology_p71_2.png",
		);
		expect(attachmentPath("", "Source note", "jpeg", 0)).toBe("Source note.jpg");
	});
});

describe("asEmbed", () => {
	it("prepends ! only when missing", () => {
		expect(asEmbed("[[snip.webp|420]]")).toBe("![[snip.webp|420]]");
		expect(asEmbed("![[snip.webp|420]]")).toBe("![[snip.webp|420]]");
		expect(asEmbed("[420](snip.webp)")).toBe("![420](snip.webp)");
	});
});

describe("portableEmbed", () => {
	it("keeps shortest and absolute embeds as-is", () => {
		expect(portableEmbed("![[snip.webp|420]]", "snip.webp", "attachments/snip.webp", 420)).toBe("![[snip.webp|420]]");
		expect(portableEmbed("![[attachments/snip.webp|420]]", "snip.webp", "attachments/snip.webp", 420)).toBe(
			"![[attachments/snip.webp|420]]",
		);
		expect(portableEmbed("![420](attachments/snip.webp)", "snip.webp", "attachments/snip.webp", 420)).toBe(
			"![420](attachments/snip.webp)",
		);
	});

	it("rewrites relative wikilinks using linktext", () => {
		expect(portableEmbed("![[../attachments/snip.webp|420]]", "snip.webp", "attachments/snip.webp", 419.6)).toBe(
			"![[snip.webp|420]]",
		);
		expect(portableEmbed("![[./snip.webp|200]]", "notes/snip.webp", "notes/snip.webp", 200)).toBe(
			"![[notes/snip.webp|200]]",
		);
	});

	it("rewrites relative markdown links using an encoded vault path", () => {
		expect(
			portableEmbed("![420](../my%20files/snip%20(1).webp)", "snip (1).webp", "my files/snip (1).webp", 420),
		).toBe("![420](my%20files/snip%20%281%29.webp)");
		expect(portableEmbed("![300](./snip.png)", "snip.png", "folder/snip.png", 300)).toBe("![300](folder/snip.png)");
	});
});

describe("snipBlock", () => {
	it("joins embed and caption or returns just the embed", () => {
		expect(snipBlock("![[a.webp|100]]", "Source: [[b]]")).toBe("![[a.webp|100]]\nSource: [[b]]");
		expect(snipBlock("![[a.webp|100]]", null)).toBe("![[a.webp|100]]");
	});
});
