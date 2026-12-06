import type { Extension } from "@codemirror/state";
import {
	base64ToArrayBuffer,
	type Editor,
	ItemView,
	MarkdownView,
	Notice,
	normalizePath,
	Plugin,
	type TFile,
	type View,
	type WorkspaceLeaf,
} from "obsidian";
import { captureRegion, copyText } from "./capture";
import { foldImageData } from "./fold";
import {
	asEmbed,
	attachmentPath,
	base64Payload,
	dataUriBytes,
	formatBytes,
	onOwnLines,
	portableEmbed,
	type SnipFormat,
	type SnipNameSource,
	snipBaseName,
	snipBlock,
	snipMarkdown,
	webLink,
} from "./format";
import { type RegionPick, pickRegion } from "./overlay";
import { DEFAULT_SETTINGS, type SnipSettings, SnipSettingTab } from "./settings";
import { type SnipSource, sourceOf } from "./source";

/** Views with nothing to snip. */
const SKIPPED_VIEWS = new Set(["empty"]);

/** A captured attachment snip waiting to be pasted, so no file is created until it's inserted. */
interface PendingSnip {
	dataUri: string;
	format: SnipFormat;
	width: number;
	source: SnipSource | null;
	includeCaption: boolean;
	clipboardText: string;
	file: TFile | null;
	saving: boolean;
}

function nameSourceOf(source: SnipSource | null): SnipNameSource | null {
	if (!source) return null;
	if ("url" in source) return source;
	const page = /^#page=(\d+)$/.exec(source.subpath)?.[1];
	return { name: source.file.basename, page };
}

export default class SnipAnywherePlugin extends Plugin {
	settings: SnipSettings = { ...DEFAULT_SETTINGS };
	/** Markdown tabs, most recently active first. A snip goes into the first one still open. */
	private recentNotes: WorkspaceLeaf[] = [];
	/** The snip button in each tab's header. */
	private buttons = new Map<View, HTMLElement>();
	private editorExtensions: Extension[] = [];
	private pick: RegionPick | null = null;
	private pendingSnip: PendingSnip | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new SnipSettingTab(this.app, this));
		this.registerEditorExtension(this.editorExtensions);
		this.applyFold();

		const { workspace } = this.app;
		workspace.onLayoutReady(() => {
			const note = workspace.getActiveViewOfType(MarkdownView);
			if (note) this.remember(note.leaf);
			this.addButtons();
		});
		this.registerEvent(workspace.on("layout-change", () => this.addButtons()));
		this.registerEvent(
			workspace.on("active-leaf-change", (leaf) => {
				if (leaf?.view instanceof MarkdownView) this.remember(leaf);
				this.addButtons();
			}),
		);
		this.registerEvent(
			workspace.on("editor-paste", (evt, editor, info) => {
				if (evt.defaultPrevented || !this.pendingSnip) return;
				const pasted = evt.clipboardData?.getData("text/plain")?.replace(/\r\n/g, "\n");
				if (pasted !== this.pendingSnip.clipboardText) return;
				evt.preventDefault();
				void this.pastePending(this.pendingSnip, editor, info.file?.path ?? "");
			}),
		);

		this.addCommand({
			id: "snip-region",
			name: "Snip a region of the current tab",
			checkCallback: (checking) => {
				const view = workspace.getActiveViewOfType(ItemView);
				if (!view || this.pick) return false;
				if (!checking) void this.snip(view.leaf);
				return true;
			},
		});
	}

	onunload(): void {
		this.pick?.cancel();
		this.pendingSnip = null;
		for (const button of this.buttons.values()) button.detach();
		this.buttons.clear();
	}

	async loadSettings(): Promise<void> {
		this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<SnipSettings> | null) };
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/** Turns the editor's image-data chips on or off to match the setting. */
	applyFold(): void {
		this.editorExtensions.length = 0;
		if (this.settings.fold) this.editorExtensions.push(foldImageData);
		this.app.workspace.updateOptions();
	}

	/** Adds the snip button to every tab in the main area and popout windows that doesn't have one yet. */
	private addButtons(): void {
		const { workspace } = this.app;
		for (const [view, button] of this.buttons) {
			if (view.containerEl.isConnected) continue;
			button.detach();
			this.buttons.delete(view);
		}
		workspace.iterateAllLeaves((leaf) => {
			const { view } = leaf;
			if (!(view instanceof ItemView) || this.buttons.has(view) || SKIPPED_VIEWS.has(view.getViewType())) return;
			const root = leaf.getRoot();
			if (root === workspace.leftSplit || root === workspace.rightSplit) return;
			this.buttons.set(view, view.addAction("square-dashed", "Snip a region", () => void this.snip(view.leaf)));
		});
	}

	private remember(leaf: WorkspaceLeaf): void {
		this.recentNotes = [leaf, ...this.recentNotes.filter((l) => l !== leaf)].slice(0, 20);
	}

	/** The note most recently worked in that's still open, other than the tab being snipped. */
	private targetNote(snipped: WorkspaceLeaf): MarkdownView | null {
		const open = new Set<WorkspaceLeaf>();
		this.app.workspace.iterateAllLeaves((leaf) => void open.add(leaf));
		for (const leaf of this.recentNotes) {
			if (leaf !== snipped && open.has(leaf) && leaf.view instanceof MarkdownView && leaf.view.file) return leaf.view;
		}
		return null;
	}

	/** Lets the user drag a rectangle on the tab, then copies the snip and pastes it into the last note. */
	async snip(leaf: WorkspaceLeaf): Promise<void> {
		const { view } = leaf;
		if (this.pick || !(view instanceof ItemView)) return;
		const { lineWidth, lineStyle, lineColor, customColor } = this.settings;
		this.pick = pickRegion(view.contentEl, {
			width: lineWidth,
			style: lineStyle,
			color: lineColor === "custom" ? customColor : null,
		});
		const region = await this.pick.result;
		this.pick = null;
		if (!region) return;

		try {
			const source = sourceOf(view, region);
			const dataUri = await captureRegion(view.contentEl.ownerDocument, region, this.settings);
			const target = this.settings.autoInsert ? this.targetNote(leaf) : null;
			const width = Math.max(1, Math.round(region.width));
			const caption = this.settings.caption ? this.caption(source, target?.file?.path ?? "") : null;
			const size = formatBytes(dataUriBytes(dataUri));
			const copiedNotice = this.settings.autoInsert
				? `Snip copied (${size}). Open a note and paste it there.`
				: `Snip copied (${size}).`;

			if (this.settings.storage === "attachment") {
				if (!target?.file) {
					// Defer creating the attachment file until the user actually pastes into a note.
					const fallbackText = snipMarkdown(dataUri, width, caption);
					await copyText(fallbackText);
					this.pendingSnip = {
						dataUri,
						format: this.settings.format,
						width,
						source,
						includeCaption: this.settings.caption,
						clipboardText: fallbackText,
						file: null,
						saving: false,
					};
					new Notice(copiedNotice);
					return;
				}
				this.pendingSnip = null;
				const file = await this.saveAttachment(dataUri, this.settings.format, target.file.path, source);
				const embed = this.attachmentEmbed(file, target.file.path, width);
				const noteText = snipBlock(embed, caption);
				const clipEmbed = portableEmbed(embed, this.app.metadataCache.fileToLinktext(file, ""), file.path, width);
				await copyText(snipBlock(clipEmbed, caption));
				await this.insert(target, noteText);
				new Notice(`Snip added to “${target.file.basename}” and copied (${size}).`);
				return;
			}

			this.pendingSnip = null;
			const text = snipMarkdown(dataUri, width, caption);
			await copyText(text);
			if (!target?.file) {
				new Notice(copiedNotice);
				return;
			}
			await this.insert(target, text);
			new Notice(`Snip added to “${target.file.basename}” and copied (${size}).`);
		} catch (error) {
			new Notice(`Couldn't snip: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Saves a captured data URI as a binary file in Obsidian's configured attachment location. */
	private async saveAttachment(
		dataUri: string,
		format: SnipFormat,
		notePath: string,
		source: SnipSource | null,
	): Promise<TFile> {
		const base = snipBaseName(nameSourceOf(source));
		// Let Obsidian resolve the attachment folder (and create it if missing) from user settings.
		const probe = await this.app.fileManager.getAvailablePathForAttachment(
			attachmentPath("", base, format, 0),
			notePath,
		);
		const slash = probe.lastIndexOf("/");
		const dir = slash === -1 ? "" : probe.slice(0, slash);
		const path = await this.uniqueAttachmentPath(dir, base, format);
		return this.app.vault.createBinary(path, base64ToArrayBuffer(base64Payload(dataUri)));
	}

	/** Picks `<base>.<ext>`, then `<base>_1.<ext>`, `<base>_2.<ext>`, … inside `dir`. */
	private async uniqueAttachmentPath(dir: string, base: string, format: SnipFormat): Promise<string> {
		for (let i = 0; ; i++) {
			const candidate = normalizePath(attachmentPath(dir, base, format, i));
			if (!this.app.vault.getAbstractFileByPath(candidate) && !(await this.app.vault.adapter.exists(candidate))) {
				return candidate;
			}
		}
	}

	/** Generates an image embed link sized to `width` using Obsidian's link preferences. */
	private attachmentEmbed(file: TFile, notePath: string, width: number): string {
		return asEmbed(this.app.fileManager.generateMarkdownLink(file, notePath, "", String(width)));
	}

	/** Saves a deferred attachment snip on paste (or reuses the saved file if pasted again) and inserts it. */
	private async pastePending(pending: PendingSnip, editor: Editor, notePath: string): Promise<void> {
		if (pending.saving) return;
		pending.saving = true;
		try {
			let file = pending.file ? this.app.vault.getFileByPath(pending.file.path) : null;
			if (!file) {
				file = await this.saveAttachment(pending.dataUri, pending.format, notePath, pending.source);
				pending.file = file;
			}
			const embed = this.attachmentEmbed(file, notePath, pending.width);
			const caption = pending.includeCaption ? this.caption(pending.source, notePath) : null;
			this.insertInEditor(editor, snipBlock(embed, caption), true);
		} catch (error) {
			new Notice(`Couldn't save snip attachment: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			pending.saving = false;
		}
	}

	/** "Source: …" linking back to the web page, PDF page or file the snip came from. */
	private caption(source: SnipSource | null, notePath: string): string | null {
		if (!source) return null;
		if ("url" in source) return `Source: ${webLink(source.url, source.title)}`;
		// A plain link, not an embed of the whole file.
		const link = this.app.fileManager.generateMarkdownLink(source.file, notePath, source.subpath).replace(/^!/, "");
		return `Source: ${link}`;
	}

	/** Inserts at the note's cursor, like a paste, without replacing any selected text. */
	private async insert(note: MarkdownView, text: string): Promise<void> {
		if (note.getMode() === "source") {
			this.insertInEditor(note.editor, text, false);
			return;
		}
		// Reading view has no cursor, so the snip goes at the end.
		if (!note.file) return;
		await this.app.vault.process(note.file, (data) => `${data}${data === "" || data.endsWith("\n") ? "" : "\n"}${text}\n`);
	}

	private insertInEditor(editor: Editor, text: string, replaceSelection: boolean): void {
		const from = replaceSelection ? editor.getCursor("from") : editor.getCursor("to");
		const to = editor.getCursor("to");
		const insert = onOwnLines(editor.getLine(from.line).slice(0, from.ch), text);
		editor.replaceRange(insert, from, to);
		// The next snip goes after this one.
		editor.setCursor(editor.offsetToPos(editor.posToOffset(from) + insert.length));
	}
}
