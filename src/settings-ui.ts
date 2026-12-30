import { colorName, MARK_COLORS, toHighlightColor } from "./highlight-colors";
import { App, Modal, Plugin, PluginSettingTab, Setting } from "obsidian";
import { DEFAULT_SETTINGS } from "./defaults";
import { FoldingHeadings } from "./settings-headings";
import type { ReaderSettings } from "./types";

/** The shared palette as dropdown options (value → name). */
const PALETTE_OPTIONS: Record<string, string> = Object.fromEntries(MARK_COLORS.map((color) => [color, colorName(color)]));

const SYNC_DESCRIPTION = "Keep reading progress, highlights, notes, bookmarks, and reading time in sync between your devices. "
  + "Each device writes its own file in the sync folder. With Obsidian Sync, turn on \"Sync all other types\" so these .json files are included.";
const HIDE_ANDROID_MENU_DESCRIPTION = "When you lift your finger after selecting text, dismiss Android's Copy, Share and Select all bar "
  + "so it does not cover the reader's toolbar. Android then also hides its selection handles: long-press again to change the selection.";
const SYNC_FOLDER_DESCRIPTION = "Vault folder for the per-device sync files. Use the same folder on every device.";
const BACKGROUND_TASKS_DESCRIPTION = "Updates book notes (highlights callout, Progress, Quotes) from every device's reading data. "
  + "Turn on for one always-on device; this setting is not synced.";

/** The per-device switch for background work. Stored in this device's local storage, never synced. */
export interface BackgroundTasksHost {
  readonly store: { readonly runBackgroundTasks: boolean };
  setRunBackgroundTasks(value: boolean): void;
}

export interface SettingsHost {
  app: App;
  getReaderSettings(): ReaderSettings;
  updateReaderSettings(patch: Partial<ReaderSettings>): void;
}

/** A number setting whose current value shows under its name. */
function addSlider(
  parent: HTMLElement,
  host: SettingsHost,
  name: string,
  key: "fontSizePercent" | "lineHeight" | "letterSpacing" | "paragraphSpacing" | "pageMargin",
  [min, max, step]: [number, number, number],
  format: (value: number) => string,
  disabled: boolean,
): void {
  const setting = new Setting(parent).setName(name).setDesc(format(host.getReaderSettings()[key]));
  setting.addSlider((slider) => slider
    .setLimits(min, max, step)
    .setValue(host.getReaderSettings()[key])
    .setDisabled(disabled)
    .onChange((value) => {
      host.updateReaderSettings({ [key]: value });
      setting.setDesc(format(value));
    }));
}

/** The reading settings; the rarely needed ones go in `more`, which can be the same element. */
function renderReading(
  container: HTMLElement,
  more: HTMLElement,
  host: SettingsHost,
  fixedLayout: boolean,
  redraw?: () => void,
): void {
  const get = (): ReaderSettings => host.getReaderSettings();

  new Setting(container)
    .setName("Reading theme")
    .setDesc("Follow Obsidian or choose a separate theme for ebooks.")
    .addDropdown((dropdown) => dropdown
      .addOptions({
        auto: "Follow Obsidian",
        light: "Light",
        dark: "Dark",
        sepia: "Sepia",
      })
      .setValue(get().theme)
      .onChange((theme) => host.updateReaderSettings({ theme: theme as ReaderSettings["theme"] })));

  new Setting(container)
    .setName("Reading layout")
    .setDesc(fixedLayout
      ? "Fixed-layout EPUBs use the layout defined by the book."
      : "Switch between paginated and continuous scrolling.")
    .addDropdown((dropdown) => {
      dropdown
        .addOptions({ paginated: "Paginated", scrolled: "Continuous scroll" })
        .setValue(get().layout)
        .setDisabled(fixedLayout)
        .onChange((layout) => host.updateReaderSettings({ layout: layout as ReaderSettings["layout"] }));
    });

  new Setting(container)
    .setName("Tap to turn pages")
    .setDesc("In paginated reading, click or tap the left half for the previous page and the right half for the next page on desktop and mobile.")
    .addToggle((toggle) => toggle
      .setValue(get().tapToTurnPages)
      .onChange((tapToTurnPages) => host.updateReaderSettings({ tapToTurnPages })));

  new Setting(container)
    .setName("Auto-hide reader chrome")
    .setDesc("Fade reader controls after navigation and reveal them on pointer, touch, or keyboard activity.")
    .addToggle((toggle) => toggle
      .setValue(get().readerChromeAutoHide)
      .onChange((readerChromeAutoHide) => host.updateReaderSettings({ readerChromeAutoHide })));

  new Setting(more)
    .setName("Interface density")
    .setDesc("Compact mode reduces decorative spacing without shrinking touch targets.")
    .addDropdown((dropdown) => dropdown
      .addOptions({ comfortable: "Comfortable", compact: "Compact" })
      .setValue(get().interfaceDensity)
      .onChange((interfaceDensity) => host.updateReaderSettings({ interfaceDensity: interfaceDensity as ReaderSettings["interfaceDensity"] })));

  new Setting(container)
    .setName("Font")
    .setDesc("Follow Obsidian for consistent typography, or keep the publisher's fonts.")
    .addDropdown((dropdown) => dropdown
      .addOptions({
        obsidian: "Follow Obsidian",
        publisher: "Publisher fonts",
        serif: "Serif",
        sans: "Sans serif",
      })
      .setValue(get().font)
      .setDisabled(fixedLayout)
      .onChange((font) => host.updateReaderSettings({ font: font as ReaderSettings["font"] })));

  addSlider(container, host, "Font size", "fontSizePercent", [80, 180, 5], (value) => `${value}%`, fixedLayout);
  addSlider(more, host, "Line height", "lineHeight", [1.2, 2.2, 0.1], (value) => value.toFixed(2), fixedLayout);
  addSlider(more, host, "Letter spacing", "letterSpacing", [-0.02, 0.12, 0.01], (value) => `${value.toFixed(2)}em`, fixedLayout);
  addSlider(more, host, "Paragraph spacing", "paragraphSpacing", [0, 1.2, 0.05], (value) => `${value.toFixed(2)}em`, fixedLayout);

  new Setting(container)
    .setName("Page width")
    .setDesc("Standard suits long-form reading; wide and full add space; edge removes page margins.")
    .addDropdown((dropdown) => dropdown
      .addOptions({
        standard: "Standard",
        wide: "Wide",
        full: "Full width",
        edge: "Edge to edge",
      })
      .setValue(get().widthMode)
      .setDisabled(fixedLayout)
      .onChange((widthMode) => host.updateReaderSettings({ widthMode: widthMode as ReaderSettings["widthMode"] })));

  addSlider(more, host, "Page margin", "pageMargin", [0, 80, 4], (value) => `${value}px`, fixedLayout);

  new Setting(container)
    .setName("Comfortable typography")
    .setDesc("Restore comfortable defaults for font, rhythm, content width, and page margins.")
    .addButton((button) => button
      .setButtonText("Restore comfortable defaults")
      .setDisabled(fixedLayout)
      .onClick(() => {
        host.updateReaderSettings({
          font: "obsidian",
          fontSizePercent: 100,
          lineHeight: 1.7,
          letterSpacing: 0.01,
          paragraphSpacing: 0.65,
          widthMode: "standard",
          contentWidth: 720,
          pageMargin: 48,
        });
        redraw?.();
      }));
}

/** The highlight settings; the rarely needed ones go in `more`, which can be the same element. */
function renderHighlights(container: HTMLElement, more: HTMLElement, host: SettingsHost): void {
  const get = (): ReaderSettings => host.getReaderSettings();

  new Setting(container)
    .setName("Default highlight color")
    .setDesc("Use this color first when creating an annotation.")
    .addDropdown((dropdown) => dropdown
      .addOptions(PALETTE_OPTIONS)
      .setValue(get().defaultHighlightColor)
      .onChange((defaultHighlightColor) => host.updateReaderSettings({ defaultHighlightColor: toHighlightColor(defaultHighlightColor) })));

  new Setting(more)
    .setName("Merge adjacent highlights")
    .setDesc("Save adjacent selections with matching chapter, color, and style as one annotation.")
    .addToggle((toggle) => toggle
      .setValue(get().connectAdjacentHighlights)
      .onChange((connectAdjacentHighlights) => host.updateReaderSettings({ connectAdjacentHighlights })));

  new Setting(more)
    .setName("Hide Android's text menu")
    .setDesc(HIDE_ANDROID_MENU_DESCRIPTION)
    .addToggle((toggle) => toggle
      .setValue(get().hideAndroidTextMenu)
      .onChange((hideAndroidTextMenu) => host.updateReaderSettings({ hideAndroidTextMenu })));
}

export class ReaderSettingsModal extends Modal {
  constructor(
    app: App,
    private readonly host: SettingsHost,
    private readonly fixedLayout: boolean,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("omni-book-reader-settings-modal");
    this.titleEl.setText("EPUB reading settings");
    this.contentEl.addClass("omni-book-reader-settings");
    renderReading(this.contentEl, this.contentEl, this.host, this.fixedLayout);
    new Setting(this.contentEl).setName("Highlights").setHeading();
    renderHighlights(this.contentEl, this.contentEl, this.host);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class OmniBookReaderSettingTab extends PluginSettingTab {
  private readonly headings: FoldingHeadings;

  constructor(app: App, private readonly host: SettingsHost & BackgroundTasksHost & Plugin) {
    super(app, host);
    this.headings = new FoldingHeadings(app);
  }

  display(): void {
    this.draw();
  }

  private draw(): void {
    const { containerEl, headings, host } = this;
    containerEl.empty();
    containerEl.addClass("omni-book-reader-settings-page");
    headings.begin(containerEl);

    const device = headings.add(containerEl, "device", "This device", { desc: "Not synced, so each device can be set differently." });
    new Setting(device)
      .setName("Run background tasks on this device")
      .setDesc(BACKGROUND_TASKS_DESCRIPTION)
      .addToggle((toggle) => toggle
        .setValue(host.store.runBackgroundTasks)
        .onChange((value) => host.setRunBackgroundTasks(value)));

    const reading = headings.add(containerEl, "reading", "Reading", { desc: "Also kept on each device, not synced." });
    const readingMain = reading.createDiv();
    renderReading(readingMain, headings.more(reading, "reading"), host, false, () => {
      const scroller = containerEl.closest(".vertical-tab-content");
      const top = scroller?.scrollTop ?? 0;
      this.draw();
      if (scroller) scroller.scrollTop = top;
    });

    const highlights = headings.add(containerEl, "highlights", "Highlights");
    const highlightsMain = highlights.createDiv();
    renderHighlights(highlightsMain, headings.more(highlights, "highlights"), host);

    const sync = headings.add(containerEl, "sync", "Sync across devices");
    new Setting(sync)
      .setName("Sync reading data")
      .setDesc(SYNC_DESCRIPTION)
      .addToggle((toggle) => toggle
        .setValue(host.getReaderSettings().syncEnabled)
        .onChange((syncEnabled) => host.updateReaderSettings({ syncEnabled })));
    new Setting(headings.more(sync, "sync"))
      .setName("Sync folder")
      .setDesc(SYNC_FOLDER_DESCRIPTION)
      .addText((text) => text
        .setPlaceholder(DEFAULT_SETTINGS.syncFolder)
        .setValue(host.getReaderSettings().syncFolder)
        .onChange((syncFolder) => host.updateReaderSettings({ syncFolder })));
  }
}
