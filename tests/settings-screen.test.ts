import "./dom";
import { describe, expect, it, vi } from "vitest";
import { settingsPage } from "./obsidian-settings";
import { DEFAULT_SETTINGS } from "../src/defaults";
import { OmniBookReaderSettingTab } from "../src/settings-ui";
import type { ReaderSettings } from "../src/types";

vi.mock("obsidian", () => import("./obsidian-settings"));

function setup() {
  const local = new Map<string, unknown>();
  const app = {
    loadLocalStorage: (key: string) => local.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => void local.set(key, value),
  };
  let settings: ReaderSettings = { ...DEFAULT_SETTINGS };
  const store = { runBackgroundTasks: false };
  const host = {
    app,
    store,
    setRunBackgroundTasks: (value: boolean) => { store.runBackgroundTasks = value; },
    getReaderSettings: () => settings,
    updateReaderSettings: (patch: Partial<ReaderSettings>) => { settings = { ...settings, ...patch }; },
  };
  const tab = new OmniBookReaderSettingTab(app as never, host as never);
  document.body.replaceChildren(tab.containerEl);
  tab.display();
  return { tab, page: settingsPage(tab.containerEl, "omni-book-reader"), store, settings: () => settings };
}

describe("settings screen", () => {
  it("has every setting, each under its heading", () => {
    expect(setup().page.rows()).toEqual({
      "This device": ["Run background tasks on this device"],
      Reading: ["Reading theme", "Reading layout", "Tap to turn pages", "Auto-hide reader chrome", "Font", "Font size", "Page width", "Comfortable typography"],
      "Reading > More": ["Interface density", "Line height", "Letter spacing", "Paragraph spacing", "Page margin"],
      Highlights: ["Default highlight color"],
      "Highlights > More": ["Merge adjacent highlights", "Hide Android's text menu"],
      "Sync across devices": ["Sync reading data"],
      "Sync across devices > More": ["Sync folder"],
    });
  });

  it("folds every heading, remembers it, and opens or closes them all", () => {
    const { tab, page } = setup();
    expect(page.headings(false)).toEqual(["More", "More", "More"]);
    page.expandAll();
    expect(page.headings(false)).toEqual([]);
    page.collapseAll();
    page.press("Reading");
    tab.display();
    expect(page.headings(true)).toEqual(["Reading"]);
  });

  it("saves each setting, and shows a slider's new value", async () => {
    const { tab, page, store, settings } = setup();
    const changes: [string, keyof ReaderSettings, unknown][] = [
      ["Reading theme", "theme", "sepia"], ["Reading layout", "layout", "scrolled"], ["Tap to turn pages", "tapToTurnPages", false],
      ["Auto-hide reader chrome", "readerChromeAutoHide", false], ["Font", "font", "serif"], ["Font size", "fontSizePercent", 145],
      ["Page width", "widthMode", "wide"], ["Interface density", "interfaceDensity", "compact"], ["Line height", "lineHeight", 2.1],
      ["Letter spacing", "letterSpacing", 0.07], ["Paragraph spacing", "paragraphSpacing", 1.1], ["Page margin", "pageMargin", 24],
      ["Merge adjacent highlights", "connectAdjacentHighlights", false], ["Hide Android's text menu", "hideAndroidTextMenu", false],
      ["Sync reading data", "syncEnabled", false], ["Sync folder", "syncFolder", "Sync"],
    ];
    for (const [name, key, value] of changes) {
      await page.control(name).use(value);
      expect(settings()[key], name).toBe(value);
    }
    await page.control("Run background tasks on this device").use(true);
    expect(store.runBackgroundTasks).toBe(true);
    expect(tab.containerEl.textContent).toContain("145%");

    await page.control("Comfortable typography").use();
    expect(settings()).toMatchObject({ font: "obsidian", fontSizePercent: 100, pageMargin: 48 });
    expect(tab.containerEl.textContent).not.toContain("145%");
  });
});
