import { type App, PluginSettingTab, type SettingDefinitionItem, setIcon } from "obsidian";
import type { SnipFormat, SnipStorage } from "./format";
import type SnipAnywherePlugin from "./main";

/** The author's Ko-fi page, also the manifest's fundingUrl. */
const KOFI_URL = "https://ko-fi.com/mdsama";

export interface SnipSettings {
	/** "inline" embeds image data directly in the note; "attachment" saves a file in Obsidian's attachment folder. */
	storage: SnipStorage;
	format: SnipFormat;
	/** 0.5–1, for WebP and JPEG. */
	quality: number;
	/** "screen" keeps every screen pixel (sharp on high-DPI displays); "standard" stores one pixel per CSS pixel. */
	resolution: "screen" | "standard";
	/** When on, snips are inserted into the most recently worked-in note as well as copied. */
	autoInsert: boolean;
	caption: boolean;
	fold: boolean;
	/** The line around the area being dragged, in CSS pixels (1–10). */
	lineWidth: number;
	lineStyle: "dashed" | "solid";
	/** "accent" follows the theme's accent color; "custom" uses `customColor`. */
	lineColor: "accent" | "custom";
	customColor: string;
}

export const DEFAULT_SETTINGS: SnipSettings = {
	storage: "inline",
	format: "webp",
	quality: 0.9,
	resolution: "screen",
	autoInsert: true,
	caption: true,
	fold: true,
	lineWidth: 2,
	lineStyle: "dashed",
	lineColor: "accent",
	customColor: "#ff3b30",
};

export class SnipSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: SnipAnywherePlugin,
	) {
		super(app, plugin);
	}

	getControlValue(key: string): unknown {
		return this.plugin.settings[key as keyof SnipSettings];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		Object.assign(this.plugin.settings, { [key]: value });
		await this.plugin.saveSettings();
		if (key === "fold") this.plugin.applyFold();
		if (key === "format" || key === "lineColor") this.update();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				type: "group",
				heading: "Snips",
				items: [
					{
						name: "Where to store snips",
						desc: "Inside the note stores image data directly in the Markdown file. Attachment folder saves image files using Obsidian's attachment location setting.",
						control: {
							type: "dropdown",
							key: "storage",
							options: { inline: "Inside the note", attachment: "Attachment folder" },
							defaultValue: DEFAULT_SETTINGS.storage,
						},
					},
					{
						name: "Image format",
						desc: "WebP keeps notes smallest. PNG is lossless but several times larger.",
						control: {
							type: "dropdown",
							key: "format",
							options: { webp: "WebP", png: "PNG", jpeg: "JPEG" },
							defaultValue: DEFAULT_SETTINGS.format,
						},
					},
					{
						name: "Quality",
						desc: "Lower quality makes smaller notes. Text stays readable down to about 80%.",
						visible: () => this.plugin.settings.format !== "png",
						control: {
							type: "slider",
							key: "quality",
							min: 0.5,
							max: 1,
							step: 0.05,
							displayFormat: (value) => `${Math.round(value * 100)}%`,
							defaultValue: DEFAULT_SETTINGS.quality,
						},
					},
					{
						name: "Resolution",
						desc: "Screen pixels stay sharp on high-resolution displays. Standard stores about a quarter of the pixels on those displays.",
						control: {
							type: "dropdown",
							key: "resolution",
							options: { screen: "Screen pixels", standard: "Standard" },
							defaultValue: DEFAULT_SETTINGS.resolution,
						},
					},
					{
						name: "Insert into last note",
						desc: "Automatically inserts each snip into the note you most recently worked in. Turn off to only copy snips to the clipboard.",
						control: { type: "toggle", key: "autoInsert", defaultValue: DEFAULT_SETTINGS.autoInsert },
					},
					{
						name: "Link to the source",
						desc: "Adds a line under each snip linking back to the web page, PDF page or note it came from.",
						control: { type: "toggle", key: "caption", defaultValue: DEFAULT_SETTINGS.caption },
					},
					{
						name: "Collapse image data in the editor",
						desc: "In source mode, shows a small chip instead of the long image text. Click the chip to see the text.",
						control: { type: "toggle", key: "fold", defaultValue: DEFAULT_SETTINGS.fold },
					},
				],
			},
			{
				type: "group",
				heading: "Selection box",
				items: [
					{
						name: "Line thickness",
						desc: "Width of the line around the area you drag. The line sits just outside the area, so it never appears in the snip.",
						control: {
							type: "slider",
							key: "lineWidth",
							min: 1,
							max: 10,
							step: 1,
							// No space, so the value doesn't wrap onto two lines beside the slider.
							displayFormat: (value) => `${value}px`,
							defaultValue: DEFAULT_SETTINGS.lineWidth,
						},
					},
					{
						name: "Line style",
						control: {
							type: "dropdown",
							key: "lineStyle",
							options: { dashed: "Dashed", solid: "Solid" },
							defaultValue: DEFAULT_SETTINGS.lineStyle,
						},
					},
					{
						name: "Line color",
						desc: "Theme accent follows your theme. Custom lets you pick any color.",
						control: {
							type: "dropdown",
							key: "lineColor",
							options: { accent: "Theme accent", custom: "Custom" },
							defaultValue: DEFAULT_SETTINGS.lineColor,
						},
					},
					{
						name: "Custom color",
						visible: () => this.plugin.settings.lineColor === "custom",
						control: { type: "color", key: "customColor", defaultValue: DEFAULT_SETTINGS.customColor },
					},
				],
			},
			{
				type: "group",
				heading: "Support",
				items: [
					{
						name: "Support Snip Anywhere",
						desc: "If Snip Anywhere helps you, you can support its development on Ko-fi.",
						render: (setting) => {
							setting.addButton((button) => {
								button.setButtonText("Support me on Ko-fi").onClick(() => window.open(KOFI_URL));
								// A button holds an icon or text, not both, so the icon goes in beside the text.
								button.buttonEl.addClass("snip-kofi-button");
								setIcon(button.buttonEl.createSpan({ cls: "snip-kofi-icon", prepend: true }), "coffee");
							});
						},
					},
				],
			},
		];
	}
}
