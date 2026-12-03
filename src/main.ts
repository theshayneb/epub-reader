import { App, Menu, Modal, Notice, Platform, Plugin, TFile, normalizePath, setIcon, type Command } from "obsidian";
import { AnnotationDocumentService, PROTOCOL_ACTION, isBookLink, type AnnotationDocumentInput, type LayoutChoice } from "./annotation-documents";
import { chooseColorOrder, chooseNoteLayout } from "./note-layout";
import { OMNI_BOOK_READER_BOOKSHELF_VIEW_TYPE, OmniBookReaderBookshelfView } from "./bookshelf-view";
import { ORIGINAL_PLUGIN_ID, loadLegacyPluginData } from "./legacy-plugin-data";
import { OMNI_BOOK_READER_VIEW_TYPE, OmniBookReaderView } from "./reader-view";
import { ReadingSyncService } from "./reading-sync";
import type { AppliedBookChange } from "./reading-sync-model";
import { OmniBookReaderSettingTab } from "./settings-ui";
import { BookNoteUpdater, setProgressInFrontmatter } from "./book-notes";
import { IndexedDbBookStorage } from "./local-book-storage";
import { ReaderDataStore, type DeviceStorage } from "./store";
import { colorName, orderColors } from "./highlight-colors";
import type { BookState, HighlightColor, ReaderSettings } from "./types";
import { isValidCfi, normalizeVaultPath, progressValue } from "./utils";

function progressText(value: number): string {
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`;
}

class RecentReadingModal extends Modal {
  constructor(app: App, private readonly store: ReaderDataStore) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("omni-book-reader-recent-modal");
    this.titleEl.setText("Recent reading");
    const books = Object.entries(this.store.snapshot.books)
      .filter(([, state]) => Boolean(state.readingStats?.lastOpenedAt))
      .sort(([, left], [, right]) => (right.readingStats?.lastOpenedAt ?? 0) - (left.readingStats?.lastOpenedAt ?? 0))
      .slice(0, 20);
    if (!books.length) {
      this.contentEl.createDiv({ cls: "omni-book-reader-empty", text: "No reading history yet" });
      return;
    }
    const list = this.contentEl.createDiv({ cls: "omni-book-reader-recent-list" });
    for (const [path, state] of books) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || file.extension.toLowerCase() !== "epub") continue;
      const button = list.createEl("button", { cls: "omni-book-reader-recent-item", attr: { type: "button" } });
      const icon = button.createSpan({ cls: "omni-book-reader-recent-icon" });
      setIcon(icon, "book-open");
      const text = button.createSpan({ cls: "omni-book-reader-recent-text" });
      text.createSpan({ cls: "omni-book-reader-recent-title", text: file.basename });
      text.createSpan({
        cls: "omni-book-reader-recent-meta",
        text: `${progressText(state.position?.fraction ?? state.readingStats?.furthestFraction ?? 0)} · ${new Date(state.readingStats!.lastOpenedAt).toLocaleString("en-US")}`,
      });
      button.addEventListener("click", () => {
        void this.app.workspace.getLeaf(true).openFile(file);
        this.close();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export default class OmniBookReaderPlugin extends Plugin {
  store!: ReaderDataStore;
  annotationDocuments!: AnnotationDocumentService;
  device!: DeviceStorage;
  private readingSync!: ReadingSyncService;
  private bookNotes!: BookNoteUpdater;
  private syncRestartTimer: number | null = null;

  async onload(): Promise<void> {
    const device: DeviceStorage = this.device = {
      load: (key) => this.app.loadLocalStorage(key) as unknown,
      save: (key, value) => this.app.saveLocalStorage(key, value),
    };
    this.store = new ReaderDataStore(this, (error) => {
      console.error("[Omni Book Reader] Failed to persist data", error);
    }, {
      books: new IndexedDbBookStorage(device),
      device,
      defaultBackgroundTasks: Platform.isDesktopApp,
    });
    await this.store.load();
    try {
      const pluginsDirectory = normalizePath(`${this.app.vault.configDir}/plugins`);
      const currentPluginDirectory = normalizePath(this.manifest.dir ?? `${pluginsDirectory}/${this.manifest.id}`);
      const legacyData = await loadLegacyPluginData(
        this.app.vault.adapter,
        pluginsDirectory,
        currentPluginDirectory,
        [this.manifest.id, ORIGINAL_PLUGIN_ID],
      );
      if (legacyData.length && this.store.mergeLegacyData(legacyData)) {
        await this.store.flush();
        new Notice("Recovered reading progress, highlights, and statistics from a previous plugin folder.");
      }
    } catch (error) {
      console.error("[Omni Book Reader] Could not recover data from a previous plugin folder", error);
    }
    this.annotationDocuments = new AnnotationDocumentService(
      this.app.vault,
      (file) => this.app.fileManager.trashFile(file),
      (sourceFile) => this.findBookNote(sourceFile),
      (input) => this.chooseBookNoteLayout(input),
    );
    this.bookNotes = new BookNoteUpdater(this);

    this.registerView(OMNI_BOOK_READER_VIEW_TYPE, (leaf) => new OmniBookReaderView(leaf, this));
    this.registerView(OMNI_BOOK_READER_BOOKSHELF_VIEW_TYPE, (leaf) => new OmniBookReaderBookshelfView(leaf, this));
    try {
      this.registerExtensions(["epub"], OMNI_BOOK_READER_VIEW_TYPE);
    } catch (error) {
      console.error("[Omni Book Reader] Could not register .epub extension", error);
      new Notice("ePub Reader could not register .epub files. Disable other EPUB reader plugins and reload Obsidian.");
    }

    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => {
      void this.openProtocolLocation(params.path, params.cfi, params.sourceVault ?? params.vault);
    });
    this.registerDomEvent(document, "click", (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a");
      const href = anchor?.getAttribute("href") ?? "";
      if (!isBookLink(href)) return;
      let url: URL;
      try {
        url = new URL(href);
      } catch {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      void this.openProtocolLocation(
        url.searchParams.get("path") ?? undefined,
        url.searchParams.get("cfi") ?? undefined,
        url.searchParams.get("sourceVault") ?? url.searchParams.get("vault") ?? undefined,
      );
    }, { capture: true });

    this.addUiCommand({
      id: "open-current-epub",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const available = file instanceof TFile && file.extension.toLowerCase() === "epub";
        if (!checking && available) void this.openEpub(file);
        return available;
      },
    }, "Open current EPUB");

    this.addUiCommand({
      id: "open-epub-bookshelf",
      callback: () => void this.openBookshelf(),
    }, "Open bookshelf");
    this.addRibbonIcon("library", "Open ePub Reader bookshelf", () => void this.openBookshelf());

    this.addUiCommand({
      id: "open-recent-epub",
      callback: () => new RecentReadingModal(this.app, this.store).open(),
    }, "Recent and continue reading");

    this.addUiCommand({
      id: "toggle-reader-sidebar",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking) view?.toggleSidebar();
        return Boolean(view);
      },
    }, "Toggle reader sidebar");

    this.addUiCommand({
      id: "toggle-current-bookmark",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking) view?.toggleBookmark();
        return Boolean(view);
      },
    }, "Add or remove bookmark here");

    this.addUiCommand({
      id: "export-current-highlights",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking && view) void view.exportAnnotations();
        return Boolean(view);
      },
    }, "Export highlights and notes from current EPUB");

    this.addUiCommand({
      id: "change-note-layout",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking && view) void view.changeNoteLayout();
        return Boolean(view);
      },
    }, "Change note layout for this book");

    this.addUiCommand({
      id: "name-highlight-colors",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking && view) view.openHighlightColors();
        return Boolean(view);
      },
    }, "Name highlight colors for this book");

    this.addUiCommand({
      id: "export-current-chapter",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking && view) void view.exportCurrentChapter();
        return Boolean(view);
      },
    }, "Export current EPUB chapter as Markdown");

    this.addUiCommand({
      id: "toggle-focus-paragraph",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking) void view?.toggleFocusMode();
        return Boolean(view);
      },
    }, "Toggle immersive reading");

    this.addUiCommand({
      id: "show-reading-stats",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking) view?.openReadingStats();
        return Boolean(view);
      },
    }, "Show reading statistics");

    this.addUiCommand({
      id: "show-reader-tutorial",
      checkCallback: (checking) => {
        const view = this.getActiveReader();
        if (!checking) view?.openTutorial();
        return Boolean(view);
      },
    }, "Reopen reader tutorial");

    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if (file instanceof TFile && file.extension.toLowerCase() === "epub") {
        this.store.renameBook(oldPath, file.path);
        this.readingSync.handleBookRename(oldPath, file.path);
      }
    }));

    this.readingSync = new ReadingSyncService(this);
    this.registerEvent(this.app.vault.on("create", (file) => {
      this.bookNotes.vaultChanged(file);
      this.readingSync.handleVaultChange(file);
    }));
    this.registerEvent(this.app.vault.on("modify", (file) => {
      this.bookNotes.vaultChanged(file);
      this.readingSync.handleVaultChange(file);
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => this.bookNotes.vaultChanged(file)));
    this.registerEvent(this.app.vault.on("rename", (file) => this.bookNotes.vaultChanged(file)));
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState !== "hidden") {
        this.bookNotes.resumed();
        return;
      }
      // Mobile apps can be suspended or killed after backgrounding, so write pending progress right away.
      for (const leaf of this.app.workspace.getLeavesOfType(OMNI_BOOK_READER_VIEW_TYPE)) {
        if (leaf.view instanceof OmniBookReaderView) leaf.view.writeProgress();
      }
      void this.store.flush();
      void this.readingSync.flush();
    });
    this.app.workspace.onLayoutReady(() => {
      void this.readingSync.start();
      if (this.store.runBackgroundTasks) this.bookNotes.start();
    });
    this.addUiCommand({
      id: "sync-reading-data",
      callback: () => void this.syncReadingDataNow(),
    }, "Sync reading data now");
    this.addUiCommand({
      id: "update-book-notes",
      callback: () => void this.updateBookNotesNow(),
    }, "Update book notes now");

    this.registerEvent(this.app.workspace.on("file-menu", (menu: Menu, file) => {
      if (!(file instanceof TFile) || file.extension.toLowerCase() !== "epub") return;
      const state = this.store.getBook(file.path);
      menu.addSeparator();
      menu.addItem((item) => item
        .setTitle(state?.hiddenFromBookshelf
          ? "Add to bookshelf"
          : "Remove from bookshelf")
        .setIcon(state?.hiddenFromBookshelf ? "library-big" : "eye-off")
        .onClick(() => {
          const book = this.store.ensureBook(file.path, { size: file.stat.size, mtime: file.stat.mtime });
          book.hiddenFromBookshelf = state?.hiddenFromBookshelf ? undefined : true;
          this.store.markChanged(0);
          this.refreshBookshelves();
          new Notice(book.hiddenFromBookshelf
            ? "Removed from the ePub Reader bookshelf"
            : "Added to the ePub Reader bookshelf");
        }));
    }));

    this.addSettingTab(new OmniBookReaderSettingTab(this.app, this));
  }

  onunload(): void {
    if (this.syncRestartTimer !== null) window.clearTimeout(this.syncRestartTimer);
    this.bookNotes?.stop();
    void this.readingSync?.flush().finally(() => this.readingSync.stop());
    void this.store?.flush();
    void this.annotationDocuments?.flush();
  }

  /** Another device's `data.json` arrived through Sync: merge its shared settings and apply them. */
  async onExternalSettingsChange(): Promise<void> {
    const before = this.store.settings;
    if (!await this.store.reloadSharedSettings()) return;
    const after = this.store.settings;
    if (before.syncEnabled !== after.syncEnabled || before.syncFolder !== after.syncFolder) this.scheduleSyncRestart();
    this.applySettingsToViews();
  }

  /** Writes this device's pending reading data to its sync file now (book closed or left). */
  flushReadingSync(): Promise<void> {
    return this.readingSync?.flush() ?? Promise.resolve();
  }

  getReaderSettings(): ReaderSettings {
    return this.store.settings;
  }

  getCoverCacheDirectory(): string {
    return normalizePath(`${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/.cover-cache`);
  }

  updateReaderSettings(patch: Partial<ReaderSettings>): void {
    const syncChanged = (patch.syncEnabled !== undefined && patch.syncEnabled !== this.store.settings.syncEnabled)
      || (patch.syncFolder !== undefined && patch.syncFolder !== this.store.settings.syncFolder);
    this.store.updateSettings(patch);
    if (syncChanged) this.scheduleSyncRestart();
    const bookshelfChanged = patch.bookshelfDisplayMode !== undefined
      || patch.bookshelfFilter !== undefined || patch.bookshelfSort !== undefined;
    if (bookshelfChanged) {
      this.refreshBookshelves();
    }
    this.applySettingsToViews();
  }

  private applySettingsToViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(OMNI_BOOK_READER_VIEW_TYPE)) {
      if (leaf.view instanceof OmniBookReaderView) {
        leaf.view.applySettings();
      }
    }
  }

  /** Asks which layout a book's note uses (and its heading order), the first time it is written. */
  private async chooseBookNoteLayout(input: AnnotationDocumentInput): Promise<LayoutChoice | null> {
    if (input.interactive === false) return null;
    const layout = await chooseNoteLayout(this.app, input.title || input.sourceFile.basename);
    if (!layout) return null;
    if (layout !== "by-color") return { layout };
    const order = await this.chooseHeadingOrder(input.state, "Save");
    return order ? { layout, order } : { layout };
  }

  /**
   * Asks for the order of a book's color headings. Undefined when the book uses
   * fewer than two colors (nothing to order), null when cancelled.
   */
  async chooseHeadingOrder(state: BookState, confirmText: string): Promise<HighlightColor[] | null | undefined> {
    const counts = new Map<HighlightColor, number>();
    for (const highlight of state.highlights) counts.set(highlight.color, (counts.get(highlight.color) ?? 0) + 1);
    if (counts.size < 2) return undefined;
    const names = state.colorNames ?? {};
    const colors = orderColors(Array.from(counts.keys()), names, state.colorOrder);
    const order = await chooseColorOrder(this.app, colors.map((color) => ({
      color,
      label: colorName(color, names),
      count: counts.get(color) ?? 0,
    })), {
      subject: "this book",
      defaultOrder: orderColors(colors, names),
      confirmText,
    });
    return order ? order.map((color) => color.toLowerCase()) : null;
  }

  /**
   * Updates a book's note right after a local edit, on the device that runs background tasks. Other
   * devices never write book notes: their edits arrive through reading sync. False when skipped.
   */
  async syncAnnotationDocuments(input: AnnotationDocumentInput): Promise<boolean> {
    if (!this.store.runBackgroundTasks) return false;
    await this.annotationDocuments.sync(input);
    await this.bookNotes.updateNow();
    return true;
  }

  /** Reads every device's sync files, then updates all book notes now and says what happened. */
  private async updateBookNotesNow(): Promise<void> {
    if (!this.store.runBackgroundTasks) {
      new Notice("Book notes are updated by your device with background tasks on. To update them here, turn on running background tasks on this device in ePub Reader settings.");
      return;
    }
    if (this.store.settings.syncEnabled) await this.readingSync.start();
    const report = await this.bookNotes.updateNow();
    if (!report) {
      new Notice("Could not update book notes. See the developer console for details.");
      return;
    }
    const parts = [report.updated.length
      ? `Updated ${report.updated.length} book ${report.updated.length === 1 ? "note" : "notes"}.`
      : "Book notes are already up to date."];
    if (report.failed.length) parts.push(`Could not update ${report.failed.length}: ${report.failed.map((item) => item.path).join(", ")}.`);
    parts.push(`${report.quoteCount} ${report.quoteCount === 1 ? "highlight is" : "highlights are"} saved as quotes.`);
    if (report.quotesUnreadable.length) parts.push(`Could not read Quotes in ${report.quotesUnreadable.join(", ")}; write it as a list, one entry per line.`);
    if (report.withoutNote.length) parts.push(`No note found for ${report.withoutNote.length} ${report.withoutNote.length === 1 ? "book" : "books"}: ${report.withoutNote.join(", ")}.`);
    new Notice(parts.join(" "), 10000);
  }

  /** Sets the book note's `Progress` to the page read on this device. Writes nothing when it already says so. */
  async recordReadingProgress(sourceFile: TFile, page: string): Promise<void> {
    const note = this.findBookNote(sourceFile);
    if (!note) return;
    await this.annotationDocuments.updateNote(note, (content) => setProgressInFrontmatter(content, progressValue(page)));
  }

  /** Turns background tasks (book note updates) on or off for this device only. */
  setRunBackgroundTasks(value: boolean): void {
    this.store.setRunBackgroundTasks(value);
    if (value) this.bookNotes.start();
    else this.bookNotes.stop();
  }

  /** Rewrites links from earlier versions in book notes. Background device only, after Sync settles. */
  async migrateLegacyLinks(): Promise<void> {
    try {
      await this.annotationDocuments.migrateLegacyProtocolLinks(
        this.store.liveBooks().map(([, state]) => state.annotationDocuments),
      );
    } catch (error) {
      console.error("[Omni Book Reader] Could not migrate legacy CFI links", error);
    }
  }

  /** The Markdown note named like the EPUB, which holds the book's highlights. */
  findBookNote(sourceFile: TFile): TFile | null {
    const linked = this.app.metadataCache.getFirstLinkpathDest(sourceFile.basename, sourceFile.path);
    if (linked && linked.extension.toLowerCase() === "md" && linked.basename === sourceFile.basename) return linked;
    return this.app.vault.getMarkdownFiles().find((file) => file.basename === sourceFile.basename) ?? null;
  }

  async openEpub(file: TFile): Promise<void> {
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({
      type: OMNI_BOOK_READER_VIEW_TYPE,
      state: { file: file.path },
      active: true,
    });
  }

  private async openBookshelf(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(OMNI_BOOK_READER_BOOKSHELF_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeftLeaf(false) ?? this.app.workspace.getLeaf(true);
      await leaf.setViewState({ type: OMNI_BOOK_READER_BOOKSHELF_VIEW_TYPE, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  onSyncedBookChanges(changes: AppliedBookChange[]): void {
    const byPath = new Map(changes.map((change) => [change.path, change]));
    for (const leaf of this.app.workspace.getLeavesOfType(OMNI_BOOK_READER_VIEW_TYPE)) {
      const view = leaf.view;
      if (!(view instanceof OmniBookReaderView) || !view.file) continue;
      const change = byPath.get(view.file.path);
      if (change) view.applySyncedChanges(change);
    }
    this.bookNotes.booksChanged();
    this.refreshBookshelves();
  }

  private scheduleSyncRestart(): void {
    // The folder is edited in a text field, so wait until typing pauses before restarting.
    if (this.syncRestartTimer !== null) window.clearTimeout(this.syncRestartTimer);
    this.syncRestartTimer = window.setTimeout(() => {
      this.syncRestartTimer = null;
      void this.readingSync.flush().then(() => this.readingSync.start());
    }, 1000);
  }

  private async syncReadingDataNow(): Promise<void> {
    if (!this.store.settings.syncEnabled) {
      new Notice("Reading sync is turned off in ePub Reader settings.");
      return;
    }
    await this.readingSync.flush();
    await this.readingSync.start();
    new Notice("Reading data synced with other devices.");
  }

  private refreshBookshelves(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(OMNI_BOOK_READER_BOOKSHELF_VIEW_TYPE)) {
      if (leaf.view instanceof OmniBookReaderBookshelfView) leaf.view.refresh();
    }
  }

  private async openProtocolLocation(pathValue: string | undefined, cfiValue: string | undefined, vaultValue: string | undefined): Promise<void> {
    if (vaultValue && vaultValue !== this.app.vault.getName()) {
      new Notice(`This CFI link belongs to another Vault: ${vaultValue}`);
      return;
    }
    const path = normalizeVaultPath(pathValue ?? "");
    const cfi = String(cfiValue ?? "").trim();
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== "epub") {
      new Notice("The EPUB in this CFI link does not exist");
      return;
    }
    if (!isValidCfi(cfi)) {
      new Notice("The reading position in this CFI link is invalid");
      return;
    }
    try {
      const leaf = this.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      if (leaf.view instanceof OmniBookReaderView) await leaf.view.navigateToCfi(cfi);
      else new Notice("Could not create the ePub Reader view");
    } catch (error) {
      console.error("[Omni Book Reader] Failed to open CFI link", error);
      new Notice("Could not open the EPUB source location");
    }
  }

  private getActiveReader(): OmniBookReaderView | null {
    const view = this.app.workspace.getActiveViewOfType(OmniBookReaderView);
    return view ?? null;
  }

  private addUiCommand(command: Omit<Command, "name">, name: string): void {
    this.addCommand({ ...command, name });
  }
}
