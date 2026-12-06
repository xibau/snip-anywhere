// Dev-vault-only harness for Snip Anywhere. Not part of the plugin.
// Drives the real flow (tab header button → drag on the overlay → capture → insert) with synthetic
// DOM events, records what each step showed to .snip-test-results.json in the vault root, and saves
// screenshots to .snip-shots/. Everything it creates lives in "Snip test/".
// The web viewer test page is served from 127.0.0.1 by this harness and split into four coloured
// quadrants, so a snip across its centre must come back with each colour in the right corner.
const { MarkdownView, Plugin } = require("obsidian");
const http = require("http");
const { clipboard, remote } = require("electron");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RESULTS = ".snip-test-results.json";
const TRIGGER = ".snip-run-checks";
const DONE = ".snip-checks-done";
const SHOTS = ".snip-shots";
const PLUGIN_ID = "snip-anywhere";
const FIXTURES = "Snip test";
const MARKER = `${FIXTURES}/.snip-fixture`;
const BUTTON = "Snip a region";
const CHECKS = ["buttons", "web", "zoom", "pdf", "note", "graph", "reading", "noTarget", "copyOnly", "attachment", "chip", "cancel", "line", "format", "popout", "settings"];

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
const YELLOW = [255, 255, 0];
const MAGENTA = [255, 0, 255];
const PAGE_TITLE = "Snip test page";
const PAGE = `<!doctype html><html><head><title>${PAGE_TITLE}</title><style>
html, body { margin: 0; overflow: hidden; }
div { position: fixed; width: 50vw; height: 50vh; }
</style></head><body>
<div style="left:0;top:0;background:#ff0000"></div><div style="left:50vw;top:0;background:#00ff00"></div>
<div style="left:0;top:50vh;background:#0000ff"></div><div style="left:50vw;top:50vh;background:#ffff00"></div>
</body></html>`;

/** A two-page PDF: page 1 solid green (0, 204, 0), page 2 solid blue. */
function makePdf() {
	const colors = ["0 0.8 0", "0 0 1"];
	const objects = [null, "<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${colors.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${colors.length} >>`];
	colors.forEach((color, i) => {
		const content = `${color} rg 0 0 612 792 re f`;
		objects[3 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << >> >>`;
		objects[4 + i * 2] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
	});
	let out = "%PDF-1.4\n";
	const offsets = [];
	for (let id = 1; id < objects.length; id++) {
		offsets[id] = out.length;
		out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
	}
	const xref = out.length;
	out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
	out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}

const NOTES = {
	"Target.md": "# Target\n\nNotes:\n",
	"Source.md": "# Source note\n\n> [!note] A callout to snip\n> Mitochondria are the powerhouse of the cell.\n\nSome more text.\n",
};

const near = (actual, expected, tolerance = 40) => actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);

module.exports = class SnipDevHarness extends Plugin {
	onload() {
		for (const name of CHECKS) {
			this.addCommand({ id: name, name: `Run check: ${name}`, callback: () => this.run([name]) });
		}
		// Runs the checks named in .snip-run-checks (on startup, and whenever the file appears), then
		// deletes it. "close" in the file closes this vault window afterwards.
		this.app.workspace.onLayoutReady(() => {
			void this.poll();
			this.registerInterval(window.setInterval(() => void this.poll(), 2000));
		});
	}

	async poll() {
		const { adapter } = this.app.vault;
		if (this.running || !(await adapter.exists(TRIGGER))) return;
		const names = (await adapter.read(TRIGGER)).split(/[\s,]+/).filter(Boolean);
		await adapter.remove(TRIGGER);
		await this.run(names.filter((n) => n !== "close"));
		if (names.includes("close")) setTimeout(() => remote.getCurrentWindow().close(), 500);
	}

	get plugin() {
		return this.app.plugins.plugins[PLUGIN_ID];
	}

	async run(names) {
		this.running = true;
		const { adapter } = this.app.vault;
		// Files the run may change through Obsidian's own saves are put back exactly as they were.
		const keep = [`${this.app.vault.configDir}/core-plugins.json`, `${this.app.vault.configDir}/plugins/${PLUGIN_ID}/data.json`];
		const saved = new Map();
		for (const path of keep) saved.set(path, (await adapter.exists(path)) ? await adapter.read(path) : null);
		const savedClipboard = clipboard.readText();
		const zoom = remote.getCurrentWebContents().getZoomFactor();
		try {
			await sleep(1500);
			// Pick up a freshly installed main.js without restarting Obsidian.
			await this.app.plugins.disablePlugin(PLUGIN_ID);
			await this.app.plugins.enablePlugin(PLUGIN_ID);
			await this.removeFixtures();
			await this.enableWebViewer();
			await this.startServer();
			for (const name of names) await this.record(name, () => this[name]());
		} finally {
			remote.getCurrentWebContents().setZoomFactor(zoom);
			this.server?.close();
			clipboard.writeText(savedClipboard);
			await sleep(3000); // let Obsidian's debounced config saves land before restoring the files
			for (const [path, text] of saved) {
				if (text !== null) await adapter.write(path, text);
				else if (await adapter.exists(path)) await adapter.remove(path);
			}
			this.running = false;
			await adapter.write(DONE, new Date().toISOString());
		}
	}

	async record(name, check) {
		const errors = [];
		const onError = (event) => errors.push(String(event.error?.stack ?? event.reason?.stack ?? event.message ?? event.reason));
		const consoleError = console.error;
		console.error = (...args) => {
			errors.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(" "));
			consoleError.apply(console, args);
		};
		window.addEventListener("error", onError);
		window.addEventListener("unhandledrejection", onError);
		const outsideBefore = this.outsideSnapshot();
		this.opened = [];
		let result;
		this.partial = {};
		try {
			result = await check();
		} catch (error) {
			result = { ...this.partial, pass: false, error: String(error?.stack ?? error) };
		} finally {
			console.error = consoleError;
			window.removeEventListener("error", onError);
			window.removeEventListener("unhandledrejection", onError);
			for (const doc of this.docs()) doc.querySelectorAll(".snip-overlay").forEach((el) => el.remove());
			this.app.setting?.close();
			for (const leaf of this.opened) leaf.detach();
			this.plugin.settings = { ...this.defaultSettings() };
			await this.plugin.saveSettings();
			this.plugin.applyFold();
		}
		result.errors = errors;
		if (errors.length > 0) result.pass = false;
		// Snips live inside notes, so nothing may appear or change outside the fixture folder.
		const outsideAfter = this.outsideSnapshot();
		result.outsideChanged = [...new Set([...outsideBefore.keys(), ...outsideAfter.keys()])].filter((p) => outsideBefore.get(p) !== outsideAfter.get(p));
		if (result.outsideChanged.length > 0) {
			result.pass = false;
			errors.push(`Files outside “${FIXTURES}” changed: ${result.outsideChanged.join(", ")}`);
		}
		const { adapter } = this.app.vault;
		const all = (await adapter.exists(RESULTS)) ? JSON.parse(await adapter.read(RESULTS)) : {};
		all[name] = { at: new Date().toISOString(), ...result };
		await adapter.write(RESULTS, JSON.stringify(all, null, 2));
	}

	defaultSettings() {
		return { storage: "inline", format: "webp", quality: 0.9, resolution: "screen", autoInsert: true, caption: true, fold: true, lineWidth: 2, lineStyle: "dashed", lineColor: "accent", customColor: "#ff3b30" };
	}

	// ---- Checks ------------------------------------------------------------------------------

	/** Every main-area tab gets the button (also after navigating to another file); sidebars don't. */
	async buttons() {
		const r = (this.partial = {});
		await this.resetFixtures("buttons");
		const note = await this.openNote("Target.md");
		const web = await this.openWeb();
		const pdf = await this.openBeside({ type: "pdf", state: { file: `${this.base}/Book.pdf` } });
		const graph = await this.openBeside({ type: "graph" });
		await sleep(500);
		const has = (leaf) => !!this.button(leaf.view);
		r.markdown = has(note);
		r.web = has(web);
		r.pdf = has(pdf);
		r.graph = has(graph);
		r.sidebars = [];
		const { leftSplit, rightSplit } = this.app.workspace;
		this.app.workspace.iterateAllLeaves((leaf) => {
			const root = leaf.getRoot();
			if ((root === leftSplit || root === rightSplit) && has(leaf)) r.sidebars.push(leaf.view.getViewType());
		});
		// Navigating a tab to another file swaps its view; the new view needs its own button.
		await note.openFile(this.app.vault.getFileByPath(`${this.base}/Source.md`));
		await sleep(500);
		r.afterNavigate = has(note);
		r.buttonCount = note.view.containerEl.querySelectorAll(`[aria-label="${BUTTON}"]`).length;
		r.shot = await this.shot("buttons");
		r.checks = {
			markdown: r.markdown,
			web: r.web,
			pdf: r.pdf,
			graph: r.graph,
			notInSidebars: r.sidebars.length === 0,
			afterNavigate: r.afterNavigate && r.buttonCount === 1,
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** A web page snip lands in the last note at its cursor, with the page's link, and nothing else changes. */
	async web() {
		const r = (this.partial = {});
		await this.resetFixtures("web");
		const target = await this.openNote("Target.md");
		const before = this.files();
		const web = await this.openWeb();
		this.focus(target);
		const region = this.region(this.webview(web), 0.3, 0.3, 0.7, 0.7);
		r.region = region;
		r.notice = await this.snip(web, region, "web-drag");
		const text = await this.read(`${this.base}/Target.md`);
		const snips = this.snipsIn(text);
		r.snipCount = snips.length;
		const snip = snips[0];
		r.width = snip?.width;
		r.mime = snip?.mime;
		r.caption = snip?.caption;
		r.textAround = text.replace(/data:[^)]+/g, "DATA");
		r.image = snip ? await this.quadrants(snip.dataUri) : null;
		r.clipboardMatches = !!snip && clipboard.readText() === snip.markdown;
		r.filesAfter = this.files();
		r.cursorAfterSnip = target.view.editor.getCursor();
		r.shot = await this.shot("web-after");
		const dpr = window.devicePixelRatio;
		r.checks = {
			notice: r.notice.startsWith("Snip added to “Target”"),
			oneSnip: r.snipCount === 1,
			webp: r.mime === "image/webp",
			widthOnScreen: r.width === Math.round(region.width),
			quadrants: r.image?.ok === true,
			sharp: !!r.image && Math.abs(r.image.width - region.width * dpr) <= 3 * dpr,
			caption: r.caption === `Source: [${PAGE_TITLE}](${this.url})`,
			atCursor: r.textAround === "# Target\n\nNotes:\n![snip|" + r.width + "](DATA)\nSource: [" + PAGE_TITLE + "](" + this.url + ")\n",
			clipboard: r.clipboardMatches,
			noNewFiles: JSON.stringify(r.filesAfter) === JSON.stringify(before),
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** At 125% zoom the capture still matches what was dragged. */
	async zoom() {
		const r = (this.partial = {});
		await this.resetFixtures("zoom");
		const contents = remote.getCurrentWebContents();
		const zoom = contents.getZoomFactor();
		try {
			contents.setZoomFactor(1.25);
			await sleep(800);
			const target = await this.openNote("Target.md");
			const web = await this.openWeb();
			this.focus(target);
			const region = this.region(this.webview(web), 0.3, 0.3, 0.7, 0.7);
			r.notice = await this.snip(web, region, "zoom-drag");
			const snip = this.snipsIn(await this.read(`${this.base}/Target.md`))[0];
			r.image = snip ? await this.quadrants(snip.dataUri) : null;
			r.width = snip?.width;
			r.expectedWidth = Math.round(region.width);
		} finally {
			contents.setZoomFactor(zoom);
			await sleep(500);
		}
		r.checks = { notice: r.notice.startsWith("Snip added"), quadrants: r.image?.ok === true, width: r.width === r.expectedWidth };
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** A PDF snip links to the page it was taken from, as a link (not an embed of the PDF). */
	async pdf() {
		const r = (this.partial = {});
		await this.resetFixtures("pdf");
		const target = await this.openNote("Target.md");
		const pdf = await this.openBeside({ type: "pdf", state: { file: `${this.base}/Book.pdf` } });
		const page = await this.waitFor(() => pdf.view.containerEl.querySelector('.page[data-page-number="2"]'), 10000, "PDF page 2");
		page.scrollIntoView({ block: "center" });
		await this.waitFor(() => page.querySelector("canvas"), 10000, "page 2 rendered");
		await sleep(1500);
		this.focus(target);
		// The middle of page 2 as it shows on screen.
		const pageBox = page.getBoundingClientRect();
		const area = pdf.view.contentEl.getBoundingClientRect();
		const top = Math.max(pageBox.top, area.top) + 20;
		const bottom = Math.min(pageBox.bottom, area.bottom) - 20;
		const region = { left: pageBox.left + pageBox.width * 0.3, top, width: pageBox.width * 0.4, height: Math.min(150, bottom - top) };
		r.region = region;
		r.notice = await this.snip(pdf, region, "pdf-drag");
		const snip = this.snipsIn(await this.read(`${this.base}/Target.md`))[0];
		r.caption = snip?.caption;
		r.colour = snip ? (await this.image(snip.dataUri)).at(0.5, 0.5) : null;
		r.checks = {
			notice: r.notice.startsWith("Snip added"),
			pageLink: /^Source: \[\[[^\]]*Book\.pdf#page=2\]\]$/.test(r.caption ?? "") || /^Source: \[[^\]]*\]\([^)]*Book\.pdf#page=2\)$/.test(r.caption ?? ""),
			notEmbed: !(r.caption ?? "").includes("!"),
			blue: !!r.colour && near(r.colour, BLUE),
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** Snipping a note's tab sends the snip to the note worked in before it, not to the snipped note. */
	async note() {
		const r = (this.partial = {});
		await this.resetFixtures("note");
		const target = await this.openNote("Target.md");
		const source = await this.openBeside({ type: "markdown", state: { file: `${this.base}/Source.md`, mode: "preview" } });
		this.focus(target);
		await sleep(300);
		const sourceBefore = await this.read(`${this.base}/Source.md`);
		const region = this.region(source.view.contentEl, 0.1, 0.1, 0.8, 0.5);
		r.notice = await this.snip(source, region, "note-drag");
		const snip = this.snipsIn(await this.read(`${this.base}/Target.md`))[0];
		r.caption = snip?.caption;
		r.sourceUnchanged = (await this.read(`${this.base}/Source.md`)) === sourceBefore;
		r.checks = {
			intoTarget: r.notice.startsWith("Snip added to “Target”") && !!snip,
			sourceUnchanged: r.sourceUnchanged,
			caption: /^Source: (\[\[[^\]]*Source\]\]|\[Source\]\([^)]*Source\.md\))$/.test(r.caption ?? ""),
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** Graph view has nothing to link back to, so its snip has no caption. */
	async graph() {
		const r = (this.partial = {});
		await this.resetFixtures("graph");
		const target = await this.openNote("Target.md");
		const graph = await this.openBeside({ type: "graph" });
		await sleep(1500);
		this.focus(target);
		r.notice = await this.snip(graph, this.region(graph.view.contentEl, 0.2, 0.2, 0.8, 0.8), "graph-drag");
		const text = await this.read(`${this.base}/Target.md`);
		const snip = this.snipsIn(text)[0];
		r.caption = snip?.caption ?? null;
		r.checks = { added: r.notice.startsWith("Snip added") && !!snip, noCaption: r.caption === null && !text.includes("Source:") };
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** A target note in reading view gets the snip appended at the end. */
	async reading() {
		const r = (this.partial = {});
		await this.resetFixtures("reading");
		const target = await this.openNote("Target.md", "preview");
		const web = await this.openWeb();
		this.focus(target);
		r.notice = await this.snip(web, this.region(this.webview(web), 0.1, 0.1, 0.3, 0.3), "reading-drag");
		const text = await this.read(`${this.base}/Target.md`);
		r.textAround = text.replace(/data:[^)]+/g, "DATA");
		await sleep(800);
		r.rendered = !!target.view.containerEl.querySelector('.markdown-preview-view img[src^="data:image/webp"]');
		r.checks = {
			notice: r.notice.startsWith("Snip added to “Target”"),
			appended: /^# Target\n\nNotes:\n!\[snip\|\d+\]\(DATA\)\nSource: \[.+\]\(.+\)\n$/.test(r.textAround),
			rendered: r.rendered,
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** With no note open, the snip is only copied. */
	async noTarget() {
		const r = (this.partial = {});
		await this.resetFixtures("noTarget");
		const web = await this.openWeb();
		this.app.workspace.setActiveLeaf(web, { focus: true });
		// Reloading the plugin forgets the notes worked in so far.
		await this.app.plugins.disablePlugin(PLUGIN_ID);
		await this.app.plugins.enablePlugin(PLUGIN_ID);
		await sleep(500);
		const others = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) others.push(leaf.view.file?.path);
		});
		r.otherNotesOpen = others;
		const texts = await Promise.all(others.filter(Boolean).map((p) => this.read(p)));
		r.notice = await this.snip(web, this.region(this.webview(web), 0.1, 0.1, 0.3, 0.3), "notarget-drag");
		r.copied = clipboard.readText();
		const textsAfter = await Promise.all(others.filter(Boolean).map((p) => this.read(p)));
		r.checks = {
			notice: r.notice.startsWith("Snip copied") && r.notice.includes("Open a note and paste it there"),
			clipboard: /^!\[snip\|\d+\]\(data:image\/webp;base64,[^)]+\)\nSource: /.test(r.copied),
			noNoteChanged: JSON.stringify(texts) === JSON.stringify(textsAfter),
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** With autoInsert off, a snip is only copied even when a target note is open. */
	async copyOnly() {
		const r = (this.partial = {});
		await this.resetFixtures("copyOnly");
		const target = await this.openNote("Target.md");
		const web = await this.openWeb();
		this.focus(target);
		const before = await this.read(`${this.base}/Target.md`);
		this.plugin.settings.autoInsert = false;
		r.notice = await this.snip(web, this.region(this.webview(web), 0.1, 0.1, 0.3, 0.3), "copyonly-drag");
		r.copied = clipboard.readText();
		r.noteUnchanged = (await this.read(`${this.base}/Target.md`)) === before;
		r.checks = {
			notice: /^Snip copied \(\d+(\.\d+)? (B|KB|MB)\)\.$/.test(r.notice),
			clipboard: /^!\[snip\|\d+\]\(data:image\/webp;base64,[^)]+\)\nSource: /.test(r.copied),
			noteUnchanged: r.noteUnchanged,
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** Attachment mode saves to Obsidian's attachment folder on insert, and defers saving until paste when no note is open. */
	async attachment() {
		const r = (this.partial = {});
		await this.resetFixtures("attachment");
		const created = [];
		const onCreate = this.app.vault.on("create", (file) => {
			if (file.extension === "webp") created.push(file);
		});
		try {
			// Part 1: with a target note open, saves immediately and inserts an attachment embed.
			const target = await this.openNote("Target.md");
			const web = await this.openWeb();
			this.focus(target);
			this.plugin.settings.storage = "attachment";
			r.insertNotice = await this.snip(web, this.region(this.webview(web), 0.1, 0.1, 0.3, 0.3), "attachment-drag");
			r.insertText = await this.read(`${this.base}/Target.md`);
			r.insertClipboard = clipboard.readText();
			r.createdOnInsert = created.map((f) => f.path);

			// Part 2: with no target note open, creates no file until pasted into a Markdown editor.
			target.detach();
			await sleep(200);
			this.app.workspace.setActiveLeaf(web, { focus: true });
			await this.app.plugins.disablePlugin(PLUGIN_ID);
			await this.app.plugins.enablePlugin(PLUGIN_ID);
			await sleep(400);
			this.plugin.settings.storage = "attachment";
			const countBeforeDeferred = created.length;
			r.deferredNotice = await this.snip(web, this.region(this.webview(web), 0.1, 0.1, 0.3, 0.3));
			r.createdBeforePaste = created.length - countBeforeDeferred;
			const pastedClip = clipboard.readText();

			const target2 = await this.openNote("Target.md");
			this.focus(target2);
			const dt = new DataTransfer();
			dt.setData("text/plain", pastedClip);
			const pasteEvt = new ClipboardEvent("paste", { clipboardData: dt, cancelable: true, bubbles: true });
			this.app.workspace.trigger("editor-paste", pasteEvt, target2.view.editor, target2.view);
			await this.waitFor(() => (created.length > countBeforeDeferred ? created[created.length - 1] : null), 5000, "deferred attachment");
			await sleep(400);
			r.afterPasteText = target2.view.editor.getValue();
			r.createdOnPaste = created.slice(countBeforeDeferred).map((f) => f.path);

			r.checks = {
				insertNotice: r.insertNotice.startsWith("Snip added to “Target”"),
				insertSavedFile: r.createdOnInsert.length === 1 && r.createdOnInsert[0].endsWith(`${PAGE_TITLE}.webp`),
				insertEmbedNoDataUri: !r.insertText.includes("data:image/") && r.insertText.includes(`${PAGE_TITLE}.webp`),
				clipboardHasEmbed: !r.insertClipboard.includes("data:image/") && r.insertClipboard.includes(`${PAGE_TITLE}.webp`),
				deferredNoOrphan: r.createdBeforePaste === 0 && r.deferredNotice.startsWith("Snip copied"),
				deferredSavedOnPaste:
					pasteEvt.defaultPrevented &&
					r.createdOnPaste.length === 1 &&
					r.createdOnPaste[0].endsWith(`${PAGE_TITLE}_1.webp`) &&
					!r.afterPasteText.includes("data:image/"),
			};
			r.pass = Object.values(r.checks).every(Boolean);
			return r;
		} finally {
			this.app.vault.offref(onCreate);
			for (const file of created) {
				const live = this.app.vault.getFileByPath(file.path);
				if (live) await this.app.vault.delete(live);
			}
		}
	}

	/** The editor folds the image data into a chip; clicking shows the text; the toggle turns it off. */
	async chip() {
		const r = (this.partial = {});
		await this.resetFixtures("chip");
		const target = await this.openNote("Target.md");
		const web = await this.openWeb();
		this.focus(target);
		await this.snip(web, this.region(this.webview(web), 0.1, 0.1, 0.4, 0.4), "chip-drag");
		const view = target.view;
		const editor = view.editor;
		const content = () => view.contentEl.querySelector(".cm-content");
		const state = () => ({
			chips: content().querySelectorAll(".snip-chip").length,
			chipText: content().querySelector(".snip-chip")?.textContent ?? null,
			rawShown: content().textContent.includes(";base64,"),
			images: content().querySelectorAll('img[src^="data:image/webp"]').length,
		});
		const snipLine = editor.getValue().split("\n").findIndex((l) => l.startsWith("![snip|"));

		// Live Preview, cursor on the snip line: Obsidian keeps image embeds rendered, so the data
		// never shows as text (only a focused editor reveals syntax, hence the window focus).
		remote.getCurrentWindow().focus();
		this.focus(target);
		editor.focus();
		editor.setCursor({ line: snipLine, ch: 2 });
		await sleep(500);
		r.livePreviewOnLine = state();
		r.shotChip = await this.shot("chip-live-preview");
		// Live Preview, cursor elsewhere: the image shows.
		editor.setCursor({ line: 0, ch: 0 });
		await sleep(500);
		r.livePreviewOffLine = state();
		r.shotImage = await this.shot("chip-image");
		// Source mode: always a chip.
		await view.setState({ ...view.getState(), mode: "source", source: true }, { history: false });
		await sleep(500);
		r.source = state();
		// Clicking the chip shows the text; moving away folds it again.
		const chip = content().querySelector(".snip-chip");
		chip?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
		await sleep(400);
		r.afterClick = state();
		editor.setCursor({ line: 0, ch: 0 });
		await sleep(400);
		r.afterLeaving = state();
		// The setting turns the chips off.
		this.plugin.settings.fold = false;
		this.plugin.applyFold();
		await sleep(500);
		r.foldOff = state();
		this.plugin.settings.fold = true;
		this.plugin.applyFold();
		await sleep(500);
		r.foldOn = state();
		r.checks = {
			noRawOnLine: !r.livePreviewOnLine.rawShown && r.livePreviewOnLine.chips + r.livePreviewOnLine.images === 1,
			imageOffLine: r.livePreviewOffLine.images === 1 && !r.livePreviewOffLine.rawShown,
			sourceChip: r.source.chips === 1 && !r.source.rawShown && /^snip · \d+ (B|KB)$/.test(r.source.chipText ?? ""),
			clickShows: r.afterClick.chips === 0 && r.afterClick.rawShown,
			foldsAgain: r.afterLeaving.chips === 1 && !r.afterLeaving.rawShown,
			settingOff: r.foldOff.chips === 0 && r.foldOff.rawShown,
			settingOn: r.foldOn.chips === 1,
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** Esc, a right-click, or a click without a drag never snips. */
	async cancel() {
		const r = (this.partial = {});
		await this.resetFixtures("cancel");
		const target = await this.openNote("Target.md");
		const web = await this.openWeb();
		this.focus(target);
		const before = await this.read(`${this.base}/Target.md`);
		this.clearNotices();
		const box = this.webview(web).getBoundingClientRect();
		const x = box.left + box.width / 2;
		const y = box.top + box.height / 2;

		let overlay = await this.startSnip(web);
		r.shotOverlay = await this.shot("cancel-overlay");
		r.hint = overlay.querySelector(".snip-hint")?.textContent;
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
		await sleep(200);
		r.escapeClosed = !document.querySelector(".snip-overlay");

		overlay = await this.startSnip(web);
		overlay.dispatchEvent(new MouseEvent("contextmenu", { clientX: x, clientY: y, button: 2, bubbles: true, cancelable: true }));
		await sleep(200);
		r.rightClickClosed = !document.querySelector(".snip-overlay");

		overlay = await this.startSnip(web);
		this.mouse(overlay, "mousedown", x, y);
		this.mouse(overlay, "mouseup", x + 1, y + 1);
		await sleep(200);
		r.clickKeptOpen = !!document.querySelector(".snip-overlay.is-idle");
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
		await sleep(1000);
		r.noteUnchanged = (await this.read(`${this.base}/Target.md`)) === before;
		r.notices = this.notices();
		r.checks = {
			hint: r.hint === "Drag to snip · Esc to cancel",
			escape: r.escapeClosed,
			rightClick: r.rightClickClosed,
			clickKeptOpen: r.clickKeptOpen,
			nothingAdded: r.noteUnchanged && r.notices.length === 0,
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** The selection line follows the thickness, style and colour settings, and never shows in the snip. */
	async line() {
		const r = (this.partial = {});
		await this.resetFixtures("line");
		const target = await this.openNote("Target.md");
		const web = await this.openWeb();
		this.focus(target);
		const region = this.region(this.webview(web), 0.3, 0.3, 0.7, 0.7);
		r.accent = this.resolvedColor("var(--interactive-accent)");
		r.default = await this.lineWhileDragging(web, region, "line-default");
		Object.assign(this.plugin.settings, { lineWidth: 8, lineStyle: "solid", lineColor: "custom", customColor: "#ff00ff" });
		r.custom = await this.lineWhileDragging(web, region, "line-custom");
		// Snipping with the thick magenta line: the image is the quadrants, with no magenta at its edges.
		r.notice = await this.snip(web, region);
		const snip = this.snipsIn(await this.read(`${this.base}/Target.md`))[0];
		r.quadrants = snip ? await this.quadrants(snip.dataUri) : null;
		if (snip) {
			const image = await this.image(snip.dataUri);
			r.edges = [image.at(0, 0.25), image.at(0.995, 0.25), image.at(0.25, 0), image.at(0.75, 0.995), image.at(0, 0.75), image.at(0.995, 0.75)];
		}
		r.checks = {
			defaultLine: r.default.width === "2px" && r.default.style === "dashed" && r.default.color === r.accent,
			customLine: r.custom.width === "8px" && r.custom.style === "solid" && r.custom.color === "rgb(255, 0, 255)",
			sizeLabelBelowLine: r.default.labelGap >= 2 && r.custom.labelGap >= 8,
			snipAdded: r.notice.startsWith("Snip added"),
			lineNotInSnip: r.quadrants?.ok === true && !!r.edges && r.edges.every((c) => !near(c, MAGENTA, 80)),
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** Starts a drag, reads the selection line's computed style, then cancels with Esc. */
	async lineWhileDragging(leaf, region, shotName) {
		const overlay = await this.startSnip(leaf);
		this.mouse(overlay, "mousedown", region.left, region.top);
		this.mouse(overlay, "mousemove", region.left + region.width, region.top + region.height);
		await sleep(150);
		const box = overlay.querySelector(".snip-selection");
		const style = getComputedStyle(box);
		const label = overlay.querySelector(".snip-size").getBoundingClientRect();
		const result = {
			width: style.outlineWidth,
			style: style.outlineStyle,
			color: style.outlineColor,
			// How far below the box the size label starts.
			labelGap: Math.round(label.top - box.getBoundingClientRect().bottom),
			shot: await this.shot(shotName),
		};
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
		await sleep(200);
		return result;
	}

	resolvedColor(css) {
		const el = document.body.createDiv();
		el.setCssProps({ color: css });
		const color = getComputedStyle(el).color;
		el.remove();
		return color;
	}

	/** PNG, JPEG and standard resolution follow the settings; turning the caption off drops it. */
	async format() {
		const r = (this.partial = {});
		await this.resetFixtures("format");
		const target = await this.openNote("Target.md");
		const web = await this.openWeb();
		this.focus(target);
		const region = this.region(this.webview(web), 0.3, 0.3, 0.7, 0.7);
		const settings = this.plugin.settings;
		const take = async (changes, name) => {
			Object.assign(settings, changes);
			const notice = await this.snip(web, region, name);
			const snips = this.snipsIn(await this.read(`${this.base}/Target.md`));
			const snip = snips[snips.length - 1];
			const image = snip ? await this.quadrants(snip.dataUri) : null;
			return { notice, mime: snip?.mime, caption: snip?.caption ?? null, ok: image?.ok, width: image?.width, kb: snip ? Math.round(snip.dataUri.length / 1024) : null };
		};
		r.png = await take({ format: "png" }, "format-png");
		r.jpeg = await take({ format: "jpeg", quality: 0.8 }, "format-jpeg");
		r.standard = await take({ format: "webp", resolution: "standard" }, "format-standard");
		r.noCaption = await take({ resolution: "screen", caption: false }, "format-nocaption");
		r.expectedStandardWidth = Math.round(region.width);
		r.checks = {
			png: r.png.mime === "image/png" && r.png.ok,
			jpeg: r.jpeg.mime === "image/jpeg" && r.jpeg.ok,
			standard: r.standard.mime === "image/webp" && r.standard.ok && Math.abs(r.standard.width - r.expectedStandardWidth) <= 1,
			noCaption: r.noCaption.ok && r.noCaption.caption === null,
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** A web viewer in a popout window snips from that window. */
	async popout() {
		const r = (this.partial = {});
		await this.resetFixtures("popout");
		const target = await this.openNote("Target.md");
		const leaf = this.app.workspace.openPopoutLeaf({ size: { width: 900, height: 700 } });
		this.opened.push(leaf);
		await leaf.setViewState({ type: "webviewer", state: { url: this.url, navigate: true } });
		await this.waitForPage(leaf);
		await sleep(1000);
		this.focus(target);
		// The user's click lands in the popout, which focuses it.
		const win = leaf.view.containerEl.win;
		remote.BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === win.location.href && w.getTitle() === win.document.title)?.focus();
		await sleep(500);
		r.notice = await this.snip(leaf, this.region(this.webview(leaf), 0.3, 0.3, 0.7, 0.7), "popout-drag");
		const snip = this.snipsIn(await this.read(`${this.base}/Target.md`))[0];
		r.image = snip ? await this.quadrants(snip.dataUri) : null;
		r.checks = { notice: r.notice.startsWith("Snip added to “Target”"), quadrants: r.image?.ok === true };
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	/** The settings page: each setting, and a Support section whose button would open Ko-fi. */
	async settings() {
		const r = (this.partial = {});
		const setting = this.app.setting;
		setting.open();
		setting.openTabById(PLUGIN_ID);
		const content = await this.waitFor(() => {
			const el = setting.activeTab?.containerEl;
			return el?.isConnected && el.querySelector("button") ? el : null;
		}, 5000, "settings tab");
		await sleep(300);
		r.names = [...content.querySelectorAll(".setting-item-name")].filter((el) => el.offsetParent !== null).map((el) => el.textContent);
		r.text = content.innerText.replace(/\s*\n+\s*/g, " | ");
		const button = [...content.querySelectorAll("button")].find((b) => b.textContent.includes("Ko-fi"));
		r.buttonHasIcon = !!button?.querySelector(".snip-kofi-icon svg");
		r.shot = await this.shotWindow("settings", content.ownerDocument);
		// The selection box group, with Custom color shown.
		this.plugin.settings.lineColor = "custom";
		setting.activeTab.update();
		await sleep(300);
		r.customColorShown = [...content.querySelectorAll(".setting-item-name")].some((el) => el.textContent === "Custom color" && el.offsetParent !== null);
		[...content.querySelectorAll(".setting-item-name")].find((el) => el.textContent === "Custom color")?.scrollIntoView({ block: "center" });
		r.shotLine = await this.shotWindow("settings-line", content.ownerDocument);
		const opened = [];
		const realOpen = window.open;
		window.open = (url) => {
			opened.push(String(url));
			return null;
		};
		try {
			button?.click();
		} finally {
			window.open = realOpen;
		}
		r.opened = opened;
		setting.close();
		const expected = ["Where to store snips", "Image format", "Quality", "Resolution", "Insert into last note", "Link to the source", "Collapse image data in the editor", "Line thickness", "Line style", "Line color", "Support Snip Anywhere"];
		r.checks = {
			allSettings: expected.every((name) => r.names.includes(name)),
			customColorHidden: !r.names.includes("Custom color"),
			customColorShown: r.customColorShown,
			buttonWithIcon: button?.textContent === "Support me on Ko-fi" && r.buttonHasIcon,
			opensKofi: opened.length === 1 && opened[0] === "https://ko-fi.com/mdsama",
		};
		r.pass = Object.values(r.checks).every(Boolean);
		return r;
	}

	// ---- Snipping ----------------------------------------------------------------------------

	button(view) {
		return view.containerEl.querySelector(`.view-actions [aria-label="${BUTTON}"]`);
	}

	/** Presses the tab's snip button the way a click does (mousedown first, which activates the tab). */
	async startSnip(leaf) {
		const button = await this.waitFor(() => this.button(leaf.view), 3000, `snip button on ${leaf.view.getViewType()}`);
		const win = button.win;
		button.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
		button.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
		button.click();
		const overlay = await this.waitFor(() => button.doc.querySelector(".snip-overlay"), 3000, "snip overlay");
		await sleep(100);
		return overlay;
	}

	mouse(target, type, x, y) {
		const win = target.win ?? window;
		target.dispatchEvent(new win.MouseEvent(type, { clientX: x, clientY: y, button: 0, buttons: type === "mouseup" ? 0 : 1, bubbles: true, cancelable: true }));
	}

	/** Drags `region` on the tab's overlay and waits for the plugin's notice. */
	async snip(leaf, region, shotName) {
		this.clearNotices();
		const overlay = await this.startSnip(leaf);
		const right = region.left + region.width;
		const bottom = region.top + region.height;
		this.mouse(overlay, "mousedown", region.left, region.top);
		this.mouse(overlay, "mousemove", (region.left + right) / 2, (region.top + bottom) / 2);
		this.mouse(overlay, "mousemove", right, bottom);
		if (shotName) await this.shotWindow(shotName, overlay.doc);
		this.mouse(overlay, "mouseup", right, bottom);
		const notice = await this.waitFor(() => this.notices().find((n) => /^(Snip added|Snip copied|Couldn't snip)/.test(n)), 10000, "snip notice");
		await sleep(400);
		return notice;
	}

	/** A rectangle covering the given fractions of `el`'s box. */
	region(el, x0, y0, x1, y1) {
		const box = el.getBoundingClientRect();
		return { left: box.left + box.width * x0, top: box.top + box.height * y0, width: box.width * (x1 - x0), height: box.height * (y1 - y0) };
	}

	/** Each `![snip|w](data:…)` in a note, with the caption line under it. */
	snipsIn(text) {
		const lines = text.split("\n");
		const snips = [];
		lines.forEach((line, i) => {
			const match = /^!\[snip\|(\d+)\]\((data:(image\/[\w+.-]+);base64,[^)]+)\)$/.exec(line);
			if (!match) return;
			const caption = lines[i + 1]?.startsWith("Source:") ? lines[i + 1] : null;
			snips.push({ width: Number(match[1]), dataUri: match[2], mime: match[3], caption, markdown: caption ? `${line}\n${caption}` : line });
		});
		return snips;
	}

	async image(dataUri) {
		const img = new Image();
		img.src = dataUri;
		await img.decode();
		const canvas = document.createElement("canvas");
		canvas.width = img.naturalWidth;
		canvas.height = img.naturalHeight;
		const context = canvas.getContext("2d");
		context.drawImage(img, 0, 0);
		const at = (fx, fy) => {
			const x = Math.max(0, Math.floor(fx * canvas.width) - 2);
			const y = Math.max(0, Math.floor(fy * canvas.height) - 2);
			const data = context.getImageData(x, y, 5, 5).data;
			const sum = [0, 0, 0];
			for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
			return sum.map((v) => Math.round(v / (data.length / 4)));
		};
		return { width: canvas.width, height: canvas.height, at };
	}

	/** A snip across the test page's centre has red, green, blue and yellow in its four corners. */
	async quadrants(dataUri) {
		const image = await this.image(dataUri);
		const colours = { topLeft: image.at(0.25, 0.25), topRight: image.at(0.75, 0.25), bottomLeft: image.at(0.25, 0.75), bottomRight: image.at(0.75, 0.75) };
		const ok = near(colours.topLeft, RED) && near(colours.topRight, GREEN) && near(colours.bottomLeft, BLUE) && near(colours.bottomRight, YELLOW);
		return { ok, width: image.width, height: image.height, ...colours };
	}

	// ---- Tabs --------------------------------------------------------------------------------

	async openNote(name, mode = "source") {
		const leaf = this.app.workspace.getLeaf("tab");
		this.opened.push(leaf);
		await leaf.openFile(this.app.vault.getFileByPath(`${this.base}/${name}`), { active: true, state: { mode } });
		await sleep(300);
		if (mode === "source") {
			const { editor } = leaf.view;
			editor.setCursor({ line: editor.lastLine(), ch: 0 });
		}
		this.focus(leaf);
		return leaf;
	}

	async openBeside(viewState) {
		const leaf = this.app.workspace.getLeaf("split", "vertical");
		this.opened.push(leaf);
		await leaf.setViewState({ ...viewState, active: false });
		await sleep(800);
		return leaf;
	}

	async openWeb() {
		const leaf = await this.openBeside({ type: "webviewer", state: { url: this.url, navigate: true } });
		await this.waitForPage(leaf);
		await sleep(800);
		return leaf;
	}

	webview(leaf) {
		return leaf.view.containerEl.querySelector("webview");
	}

	async waitForPage(leaf) {
		await this.waitFor(() => {
			try {
				return this.webview(leaf)?.getTitle() === PAGE_TITLE;
			} catch {
				return false;
			}
		}, 10000, "test page in the web viewer");
	}

	focus(leaf) {
		this.app.workspace.setActiveLeaf(leaf, { focus: true });
	}

	async enableWebViewer() {
		const internal = this.app.internalPlugins;
		const viewer = internal.getPluginById?.("webviewer") ?? internal.plugins?.webviewer;
		if (viewer?.enabled) return;
		if (internal.enablePluginAndSave) await internal.enablePluginAndSave("webviewer");
		else await viewer.enable(true);
		await sleep(500);
	}

	startServer() {
		return new Promise((resolve) => {
			this.server = http.createServer((request, response) => {
				response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				response.end(PAGE);
			});
			this.server.listen(0, "127.0.0.1", () => {
				this.url = `http://127.0.0.1:${this.server.address().port}/page.html`;
				resolve();
			});
		});
	}

	// ---- Fixtures ----------------------------------------------------------------------------

	/** A fresh fixture folder per check; paths are never reused (see Branch Mover's harness for why). */
	async resetFixtures(name) {
		const { vault } = this.app;
		if (!vault.getFolderByPath(FIXTURES)) await vault.createFolder(FIXTURES);
		await vault.adapter.write(MARKER, "Made by snip-dev-harness. Safe to delete.\n");
		this.base = `${FIXTURES}/${name} ${Date.now().toString(36)}`;
		await vault.createFolder(this.base);
		for (const [file, text] of Object.entries(NOTES)) await vault.create(`${this.base}/${file}`, text);
		await vault.createBinary(`${this.base}/Book.pdf`, makePdf().buffer);
		await sleep(300);
	}

	/** Deletes the previous run's fixture folders; only ever the folder this harness made. */
	async removeFixtures() {
		const { vault } = this.app;
		const root = vault.getFolderByPath(FIXTURES);
		if (!root) return;
		if (!(await vault.adapter.exists(MARKER))) throw new Error(`“${FIXTURES}” exists but wasn't made by the harness; not touching it.`);
		for (const child of [...root.children]) await vault.delete(child, true);
		await sleep(1000);
	}

	/** Path → modified time for every file outside the fixture folder. */
	outsideSnapshot() {
		return new Map(
			this.app.vault
				.getFiles()
				.filter((f) => !f.path.startsWith(`${FIXTURES}/`))
				.map((f) => [f.path, f.stat.mtime]),
		);
	}

	files() {
		return this.app.vault
			.getFiles()
			.map((f) => f.path)
			.filter((p) => p.startsWith(`${this.base}/`))
			.sort();
	}

	/** The file as saved on disk, after saving any editor that has it open (editors save on a delay). */
	async read(path) {
		const views = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView && leaf.view.file?.path === path) views.push(leaf.view);
		});
		for (const view of views) await view.save();
		return this.app.vault.adapter.read(path);
	}

	// ---- Notices, waiting, screenshots -------------------------------------------------------

	docs() {
		const docs = [document];
		this.app.workspace.iterateAllLeaves((leaf) => {
			const doc = leaf.view?.containerEl?.doc;
			if (doc && !docs.includes(doc)) docs.push(doc);
		});
		return docs;
	}

	notices() {
		return this.docs().flatMap((doc) => [...doc.querySelectorAll(".notice")].map((n) => n.textContent));
	}

	clearNotices() {
		for (const doc of this.docs()) doc.querySelectorAll(".notice").forEach((n) => n.remove());
	}

	async waitFor(get, timeout, what) {
		const end = Date.now() + timeout;
		for (;;) {
			const value = get();
			if (value) return value;
			if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
			await sleep(100);
		}
	}

	async saveShot(name, image) {
		const png = image.toPNG();
		const { adapter } = this.app.vault;
		if (!(await adapter.exists(SHOTS))) await adapter.mkdir(SHOTS);
		await adapter.writeBinary(`${SHOTS}/${name}.png`, png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength));
		return `${SHOTS}/${name}.png`;
	}

	/** Like shot(), for the window that shows `doc` (Settings and popouts have their own windows). */
	async shotWindow(name, doc) {
		if (doc === document) return this.shot(name);
		try {
			await sleep(300);
			const contents = remote.webContents.getAllWebContents().find((c) => {
				try {
					return c.getTitle() === doc.title && c.getURL() === doc.defaultView.location.href;
				} catch {
					return false;
				}
			});
			if (!contents) return "screenshot failed: window not found";
			return await this.saveShot(name, await contents.capturePage());
		} catch (error) {
			return `screenshot failed: ${error?.message ?? error}`;
		}
	}

	async shot(name) {
		try {
			await sleep(300);
			return await this.saveShot(name, await remote.getCurrentWebContents().capturePage());
		} catch (error) {
			return `screenshot failed: ${error?.message ?? error}`;
		}
	}
};
