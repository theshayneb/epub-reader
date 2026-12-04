import { DURATION_PROPERTY, isReadingMove, parsePageCount, printedPage } from "./reading-position";
import { Overlayer } from "foliate-js/overlayer.js";
import { FootnoteHandler } from "foliate-js/footnotes.js";
import {
  FileView,
  Menu,
  Modal,
  Notice,
  Platform,
  TFile,
  WorkspaceLeaf,
  setIcon,
} from "obsidian";
import type { AnnotationDocumentInput } from "./annotation-documents";
import { comparePosition } from "./annotation-documents";
import { annotationValueAtPoint } from "./annotation-hit-test";
import { exportChapterMarkdown } from "./chapter-export";
import { readEpubBinaryCandidates } from "./epub-binary";
import { installBlobUrlRegistry } from "./blob-url-registry";
import { extractEpubCover } from "./epub-cover";
import { connectAdjacentHighlightRanges } from "./highlight-range-connection";
import {
  bookLoadTimeout,
  createEpubBook,
  isReadableEpubArchive,
  withLoadTimeout,
} from "./epub-loader";
import {
  installDesktopFoliateIframeSandboxPatch,
  installFoliateBlobIframePatch,
} from "./foliate-runtime-patches";
import { clearInlinedResourceCache } from "./foliate-blob-markup-normalizer";
import { addDeviceReadingTime, markHighlightEdited, recordBookmarkDeletion, recordHighlightDeletion, setCompletion } from "./edit-records";
import { installFoliateCustomElementGuard } from "./foliate-custom-element-guard";
import { extensionForBlob, safeFileName, saveBlobToVault, sourceToBlob } from "./media-utils";
import { applyReflowableLayout, coveredBottom, resolveViewportWidth } from "./reader-layout";
import { ReaderUiState } from "./reader-ui-state";
import {
  decideSelectionPageTurn,
  isPageTurnTap,
  isTextSelectionGesture,
  mobilePageTurnDirection,
  pageTurnCrossesSection,
  selectionEdgePageTurnDirection,
  shouldConsumeTouchSelectionMove,
  shouldDismissNativeSelectionMenu,
  shouldDismissSelectionOnClick,
  shouldSuppressTouchPageTurn,
  swipePageTurnDirection,
  tapPageTurnDirection,
  type SelectionPageTurnSource,
} from "./mobile-input";
import { installPublicationSanitizer } from "./sanitizer";
import { lookUpSelection, lookupSummary, lookupTag, type LookupResult } from "./word-lookup";
import { SearchSession } from "./search-session";
import { canNavigateToSavedLocation } from "./saved-location";
import { ReaderSettingsModal, type SettingsHost } from "./settings-ui";
import type { ReaderDataStore } from "./store";
import type {
  BookState,
  Bookmark,
  FoliateBook,
  FoliateLocation,
  FoliateSearchItem,
  FoliateTocItem,
  FoliateViewElement,
  HighlightColor,
  HighlightStyle,
  ReaderHighlight,
  ReadingPosition,
  ReadingStats,
  ReaderSettings,
} from "./types";
import { chooseNoteLayout } from "./note-layout";
import { LookupPanel } from "./lookup-panel";
import { colorName, compareColors, hasCustomColorName, HighlightColorsModal, MARK_COLORS, paletteColors } from "./highlight-colors";
import { DEFAULT_FILTERS, FilterBar, matchesDate, type AnnotationFilters } from "./annotation-filters";
import type { AppliedBookChange } from "./reading-sync-model";
import {
  createId,
  excerptToText,
  formatLanguageValue,
  isEditableTarget,
  isValidCfi,
} from "./utils";

export const OMNI_BOOK_READER_VIEW_TYPE = "omni-book-reader-mod-view";

let foliateViewModulePromise: Promise<unknown> | null = null;

async function ensureFoliateViewModule(): Promise<void> {
  installFoliateCustomElementGuard();
  foliateViewModulePromise ??= import("foliate-js/view.js");
  await foliateViewModulePromise;
}

/** The color of highlights saved from Define: blue. */
const DEFINITION_COLOR = MARK_COLORS[2];

/** A color offered in a picker: its value and the name shown for it. */
interface ColorChoice {
  value: HighlightColor;
  label: string;
}

const HIGHLIGHT_STYLES: Record<HighlightStyle, { label: string; icon: string }> = {
  highlight: { label: "Highlight", icon: "highlighter" },
  underline: { label: "Underline", icon: "underline" },
  strikethrough: { label: "Strikethrough", icon: "strikethrough" },
  squiggly: { label: "Squiggly underline", icon: "waves" },
};

type SidebarTab = "toc" | "search" | "bookmarks" | "highlights";

interface PendingSelection {
  cfi: string;
  text: string;
  sectionIndex: number;
  selection: Selection;
}

interface HighlightEdit {
  note: string;
  color: HighlightColor;
  style: HighlightStyle;
  tags: string[];
}

function parseTags(value: string): string[] {
  return Array.from(new Set(value
    .split(/[,\n]/)
    .map((tag) => tag.replace(/\s+/g, " ").trim().slice(0, 50))
    .filter(Boolean)))
    .slice(0, 20);
}

function annotationFor(highlight: ReaderHighlight): { value: string; color: string; style: HighlightStyle } {
  return {
    value: highlight.cfi,
    color: highlight.color,
    style: highlight.style,
  };
}

function isDomRange(value: unknown): value is Range {
  if (!value || typeof value !== "object") return false;
  const range = value as Partial<Range>;
  return Boolean(
    range.startContainer
    && range.endContainer
    && typeof range.comparePoint === "function"
    && typeof range.cloneRange === "function",
  );
}

export interface ReaderPluginHost extends SettingsHost {
  store: ReaderDataStore;
  updateReaderSettings(patch: Partial<ReaderSettings>): void;
  /** Updates the book note after a local edit; false (and nothing written) unless this device runs background tasks. */
  syncAnnotationDocuments(input: AnnotationDocumentInput): Promise<boolean>;
  chooseHeadingOrder(state: BookState, confirmText: string): Promise<HighlightColor[] | null | undefined>;
  /** Writes this device's pending reading data to its sync file now. */
  flushReadingSync(): Promise<void>;
  /** Sets the book note's `Progress` to the page read on this device (when it differs). */
  recordReadingProgress(sourceFile: TFile, page: string): Promise<void>;
  findBookNote(sourceFile: TFile): TFile | null;
}

/**
 * Saving the position writes this device's book storage, so wait until page turning pauses rather than
 * doing it while the next chapter loads. Closing the book still saves immediately.
 */
const POSITION_SAVE_DELAY_MS = 2000;

/** How often the page read is written to the book note's `Progress` while reading continues. */
const PROGRESS_WRITE_INTERVAL_MS = 3 * 60 * 1000;

/** How long after restoring or following another device's position the reader's moves are not reading. */
const PASSIVE_NAVIGATION_MS = 4000;

/** Shown where a book note would be written on a device that leaves book notes to another device. */
const NOTES_ON_OTHER_DEVICE = "Book notes are updated by your device with background tasks on.";

/** Wait for Android to finish adjusting a touch selection before dismissing its text menu. */
const NATIVE_MENU_DISMISS_DELAY_MS = 350;

/** How long a just-cleared selection can still be looked up (Android may clear it as the toolbar is tapped). */
const RECENT_SELECTION_MS = 10000;

function iconButton(parent: HTMLElement, icon: string, label: string): HTMLButtonElement {
  const button = parent.createEl("button", {
    cls: "omni-book-reader-icon-button clickable-icon",
    attr: { type: "button", "aria-label": label, title: label },
  });
  setIcon(button, icon);
  return button;
}

function percentage(value: number): string {
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`;
}

function duration(value: number): string {
  const minutes = Math.max(0, Math.round(value / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder
    ? `${hours} hr ${remainder} min`
    : `${hours} hr`;
}

class ReadingStatsModal extends Modal {
  constructor(
    app: ReaderPluginHost["app"],
    private readonly stats: ReadingStats,
    private readonly sessionMs: number,
    private readonly onToggleComplete: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("omni-book-reader-stats-modal");
    this.titleEl.setText("Reading statistics");
    const grid = this.contentEl.createDiv({ cls: "omni-book-reader-stats-grid" });
    const fraction = this.stats.furthestFraction;
    const estimated = fraction >= 0.02
      ? this.stats.totalReadingMs / fraction * (1 - fraction)
      : 0;
    for (const [label, value] of [
      ["This session", duration(this.sessionMs)],
      ["Total reading", duration(this.stats.totalReadingMs)],
      ["Reading progress", percentage(fraction)],
      ["Estimated remaining", estimated ? duration(estimated) : "Not enough data"],
      ["Completion status", this.stats.completedAt
        ? `Finished · ${new Date(this.stats.completedAt).toLocaleDateString("en-US")}`
        : "Reading"],
    ]) {
      const item = grid.createDiv({ cls: "omni-book-reader-stat-item" });
      item.createDiv({ cls: "omni-book-reader-stat-label", text: label });
      item.createDiv({ cls: "omni-book-reader-stat-value", text: value });
    }
    const actions = this.contentEl.createDiv({ cls: "omni-book-reader-modal-actions" });
    const close = actions.createEl("button", { text: "Close" });
    const complete = actions.createEl("button", { cls: "mod-cta", text: this.stats.completedAt ? "Mark as unfinished" : "Mark as finished" });
    close.addEventListener("click", () => this.close());
    complete.addEventListener("click", () => {
      this.onToggleComplete();
      this.close();
    });
  }
}

class HighlightActionsModal extends Modal {
  constructor(
    app: ReaderPluginHost["app"],
    private readonly highlight: ReaderHighlight,
    private readonly colors: ColorChoice[],
    private readonly onSave: (edit: HighlightEdit) => Promise<void>,
    private readonly onDelete: () => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("omni-book-reader-highlight-modal");
    this.titleEl.setText("Edit annotation");
    this.contentEl.createDiv({ cls: "omni-book-reader-highlight-quote", text: this.highlight.text });
    this.contentEl.createDiv({ cls: "omni-book-reader-highlight-chapter", text: this.highlight.chapter });
    const label = this.contentEl.createEl("label", { cls: "omni-book-reader-note-label", text: "Note" });
    const textarea = label.createEl("textarea", {
      cls: "omni-book-reader-note-input",
      attr: {
        placeholder: "Write your thoughts about this highlight…",
        maxlength: "20000",
        rows: "7",
        "aria-label": "Highlight note",
      },
    });
    textarea.value = this.highlight.note ?? "";
    const options = this.contentEl.createDiv({ cls: "omni-book-reader-annotation-options" });
    const colorLabel = options.createEl("label", { text: "Color" });
    const colorSelect = colorLabel.createEl("select", { attr: { "aria-label": "Annotation color" } });
    for (const choice of this.colors) colorSelect.createEl("option", { text: choice.label, value: choice.value });
    colorSelect.value = this.highlight.color;
    // New highlights are always plain highlights; an older underline and so on can be turned into one.
    let style: HighlightStyle = this.highlight.style;
    if (style !== "highlight") {
      const change = options.createEl("button", { text: `Change this ${HIGHLIGHT_STYLES[style].label.toLowerCase()} to a highlight`, attr: { type: "button" } });
      change.addEventListener("click", () => {
        style = "highlight";
        change.remove();
      });
    }
    const tagsLabel = this.contentEl.createEl("label", { cls: "omni-book-reader-note-label", text: "Tags" });
    const tagsInput = tagsLabel.createEl("input", {
      cls: "omni-book-reader-tags-input",
      type: "text",
      attr: { placeholder: "Tags, separated by commas", "aria-label": "Annotation tags" },
    });
    tagsInput.value = this.highlight.tags.join(", ");
    this.contentEl.createDiv({ cls: "omni-book-reader-note-hint", text: "Clear and save to remove the note; the highlight remains." });
    const actions = this.contentEl.createDiv({ cls: "omni-book-reader-modal-actions" });
    const cancel = actions.createEl("button", { text: "Close" });
    const remove = actions.createEl("button", { cls: "mod-warning", text: "Delete highlight" });
    const save = actions.createEl("button", { cls: "mod-cta", text: "Save note" });
    cancel.addEventListener("click", () => this.close());
    remove.addEventListener("click", () => {
      void this.runAction([cancel, remove, save], async () => this.onDelete());
    });
    save.addEventListener("click", () => {
      void this.runAction([cancel, remove, save], async () => this.onSave({
        note: textarea.value,
        color: colorSelect.value,
        style,
        tags: parseTags(tagsInput.value),
      }));
    });
    window.setTimeout(() => textarea.focus(), 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async runAction(buttons: HTMLButtonElement[], action: () => Promise<void>): Promise<void> {
    for (const button of buttons) button.disabled = true;
    try {
      await action();
      this.close();
    } catch (error) {
      console.error("[Omni Book Reader] Highlight action failed", error);
      new Notice(error instanceof Error ? error.message : "Could not save the highlight note");
      for (const button of buttons) button.disabled = false;
    }
  }
}

/** Asks only for tags right after a highlight is made from the selection toolbar. */
class HighlightTagsModal extends Modal {
  constructor(
    app: ReaderPluginHost["app"],
    private readonly highlight: ReaderHighlight,
    private readonly onSave: (tags: string[]) => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("omni-book-reader-highlight-modal");
    this.titleEl.setText("Add tags");
    this.contentEl.createDiv({ cls: "omni-book-reader-highlight-quote", text: this.highlight.text });
    this.contentEl.createDiv({ cls: "omni-book-reader-highlight-chapter", text: this.highlight.chapter });
    const tagsLabel = this.contentEl.createEl("label", { cls: "omni-book-reader-note-label", text: "Tags" });
    const tagsInput = tagsLabel.createEl("input", {
      cls: "omni-book-reader-tags-input",
      type: "text",
      attr: { placeholder: "Tags, separated by commas", "aria-label": "Annotation tags" },
    });
    tagsInput.value = this.highlight.tags.join(", ");
    const actions = this.contentEl.createDiv({ cls: "omni-book-reader-modal-actions" });
    const cancel = actions.createEl("button", { text: "Skip" });
    const save = actions.createEl("button", { cls: "mod-cta", text: "Save tags" });
    const submit = (): void => {
      cancel.disabled = true;
      save.disabled = true;
      void this.onSave(parseTags(tagsInput.value)).then(() => this.close(), (error: unknown) => {
        console.error("[Omni Book Reader] Could not save highlight tags", error);
        new Notice(error instanceof Error ? error.message : "Could not save the highlight tags");
        cancel.disabled = false;
        save.disabled = false;
      });
    };
    cancel.addEventListener("click", () => this.close());
    save.addEventListener("click", submit);
    tagsInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        submit();
      }
    });
    window.setTimeout(() => tagsInput.focus(), 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class FootnotePreviewModal extends Modal {
  constructor(
    app: ReaderPluginHost["app"],
    private readonly preview: FoliateViewElement,
    private readonly href: string,
    private readonly onNavigate: (href: string) => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("omni-book-reader-footnote-modal");
    this.titleEl.setText("Footnote preview");
    const host = this.contentEl.createDiv({ cls: "omni-book-reader-footnote-preview" });
    host.appendChild(this.preview);
    const actions = this.contentEl.createDiv({ cls: "omni-book-reader-modal-actions" });
    const close = actions.createEl("button", { text: "Close" });
    const navigate = actions.createEl("button", { cls: "mod-cta", text: "Go to text" });
    close.addEventListener("click", () => this.close());
    navigate.addEventListener("click", () => {
      void this.onNavigate(this.href).then(() => this.close());
    });
  }

  onClose(): void {
    try { this.preview.close(); } catch { /* Preview may not have completed loading. */ }
    this.preview.remove();
    this.contentEl.empty();
  }
}

class ImagePreviewModal extends Modal {
  private blobPromise: Promise<Blob> | null = null;

  constructor(
    app: ReaderPluginHost["app"],
    private readonly source: string,
    private readonly alt: string,
    private readonly onSave: (blob: Blob) => Promise<string>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("omni-book-reader-image-modal");
    this.titleEl.setText(this.alt || "Book image");
    const viewport = this.contentEl.createDiv({ cls: "omni-book-reader-image-preview" });
    const image = viewport.createEl("img", { attr: { src: this.source, alt: this.alt || "Book image" } });
    const controls = this.contentEl.createDiv({ cls: "omni-book-reader-image-controls" });
    controls.createSpan({ text: "Zoom" });
    const zoom = controls.createEl("input", { type: "range", attr: { min: "50", max: "400", value: "100", step: "10", "aria-label": "Image zoom" } });
    const zoomText = controls.createSpan({ text: "100%" });
    zoom.addEventListener("input", () => {
      const value = Number(zoom.value);
      image.setCssStyles({ width: `${value}%` });
      zoomText.setText(`${value}%`);
    });
    const actions = this.contentEl.createDiv({ cls: "omni-book-reader-modal-actions" });
    const close = actions.createEl("button", { text: "Close" });
    const save = actions.createEl("button", { cls: "mod-cta", text: "Save to vault" });
    close.addEventListener("click", () => this.close());
    save.addEventListener("click", () => void this.run(save, async () => {
      const path = await this.onSave(await this.getBlob());
      new Notice(`Image saved: ${path}`);
    }));
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private getBlob(): Promise<Blob> {
    this.blobPromise ??= sourceToBlob(this.source);
    return this.blobPromise;
  }

  private async run(button: HTMLButtonElement, action: () => Promise<void>): Promise<void> {
    button.disabled = true;
    try { await action(); }
    catch (error) { new Notice(error instanceof Error ? error.message : "Image operation failed"); }
    finally { button.disabled = false; }
  }
}

class ReaderTutorialModal extends Modal {
  constructor(app: ReaderPluginHost["app"]) { super(app); }

  onOpen(): void {
    this.modalEl.addClass("omni-book-reader-tutorial-modal");
    this.titleEl.setText("Start comfortable reading");
    const steps = this.contentEl.createDiv({ cls: "omni-book-reader-tutorial" });
    const tutorialSteps: Array<[string, string, string]> = [
      ["library", "Continue from the shelf", "The continue card returns to your latest position."],
      ["list-tree", "Everything in one sidebar", "Contents, search, annotations, and bookmarks remember your tab."],
      ["mouse-pointer-2", "Select to annotate", "New selections and saved annotations use separate tools."],
      ["sliders-horizontal", "Appearance and page jump", "Open appearance at the top and jump from the page control below."],
    ];
    for (const [icon, title, detail] of tutorialSteps) {
      const card = steps.createDiv({ cls: "omni-book-reader-tutorial-step" });
      const mark = card.createSpan();
      setIcon(mark, icon);
      const text = card.createDiv();
      text.createDiv({ cls: "omni-book-reader-tutorial-title", text: title });
      text.createDiv({ cls: "omni-book-reader-tutorial-detail", text: detail });
    }
    const actions = this.contentEl.createDiv({ cls: "omni-book-reader-modal-actions" });
    actions.createEl("button", { cls: "mod-cta", text: "Start reading" }).addEventListener("click", () => this.close());
  }
}

export class OmniBookReaderView extends FileView {
  private rootEl: HTMLElement | null = null;
  private sidebarEl: HTMLElement | null = null;
  private sidebarBackdropEl: HTMLElement | null = null;
  private viewerEl: HTMLElement | null = null;
  private readingAreaEl: HTMLElement | null = null;
  private loadingEl: HTMLElement | null = null;
  private localStatusEl: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private chapterEl: HTMLElement | null = null;
  private progressEl: HTMLInputElement | null = null;
  private progressTextEl: HTMLElement | null = null;
  private locationTextEl: HTMLElement | null = null;
  private immersiveLocationEl: HTMLElement | null = null;
  private readingStatsEl: HTMLElement | null = null;
  private bookmarkButton: HTMLButtonElement | null = null;
  private focusButton: HTMLButtonElement | null = null;
  private quickSettingsButton: HTMLButtonElement | null = null;
  private quickSettingsEl: HTMLElement | null = null;
  private selectionToolbarEl: HTMLElement | null = null;
  private pageJumpEl: HTMLElement | null = null;
  private pageButtonEl: HTMLButtonElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private searchStatusEl: HTMLElement | null = null;
  private searchResultsEl: HTMLElement | null = null;
  private tocPanelEl: HTMLElement | null = null;
  private bookmarkPanelEl: HTMLElement | null = null;
  private highlightPanelEl: HTMLElement | null = null;
  private sidebarBookTitleEl: HTMLElement | null = null;
  private sidebarBookAuthorEl: HTMLElement | null = null;
  private sidebarCoverMarkEl: HTMLElement | null = null;
  private sidebarCoverEl: HTMLElement | null = null;
  private sidebarExportButton: HTMLButtonElement | null = null;
  private sidebarCoverUrl: string | null = null;
  private sidebarProgressEl: HTMLInputElement | null = null;
  private sidebarProgressTextEl: HTMLElement | null = null;
  private tabButtons = new Map<SidebarTab, HTMLButtonElement>();
  private tabCountEls = new Map<SidebarTab, HTMLElement>();
  private tabPanels = new Map<SidebarTab, HTMLElement>();
  private tocLinks = new Map<string, HTMLButtonElement>();
  private reader: FoliateViewElement | null = null;
  private bookState: BookState | null = null;
  private currentLocation: FoliateLocation = {};
  private pendingSelection: PendingSelection | null = null;
  /** The highlights list's filters (shared with PDF Annotator's Annotations panel). */
  private highlightFilters: AnnotationFilters = { ...DEFAULT_FILTERS };
  private highlightFilterBar: FilterBar | null = null;
  private highlightListEl: HTMLElement | null = null;
  private selectionColorsEl: HTMLElement | null = null;
  private sidebarOpen = !Platform.isMobile;
  private activeTab: SidebarTab = "toc";
  private searchTimer: number | null = null;
  private selectionClearTimer: number | null = null;
  private progressTimer: number | null = null;
  /** Position received from another device; the next save keeps its timestamp so devices do not echo it back as newer. */
  private syncedPosition: { position: ReadingPosition; until: number } | null = null;
  /** The reader moved because the person read on (turned a page, scrolled, followed a link) since the last position save. */
  private readMovedSinceSave = false;
  /** The book whose note's `Progress` is behind what was read here (written on close, backgrounding, every few minutes). */
  private progressUnwritten: { file: TFile; page: string } | null = null;
  private progressWriteTimer: number | null = null;
  /** Until then, navigation is the reader's own doing (restoring the saved place, following another device), not reading. */
  private passiveNavigationUntil = 0;
  private statsTimer: number | null = null;
  private lookupInFlight = false;
  private lookupPanel: LookupPanel | null = null;
  private lastSelection: { pending: PendingSelection; at: number } | null = null;
  private statsLastTick = 0;
  private statsLastActivity = 0;
  private sessionReadingMs = 0;
  private focusMode = false;
  private quickSettingsOpen = false;
  private chromeTimer: number | null = null;
  private localStatusTimer: number | null = null;
  private readonly uiState = new ReaderUiState((overlay, chromeHidden) => {
    this.rootEl?.toggleClass("is-chrome-hidden", chromeHidden);
    this.rootEl?.setAttribute("data-active-overlay", overlay ?? "");
  });
  private ownsFullscreen = false;
  private sidebarOpenBeforeFocus = false;
  private loadGeneration = 0;
  private cleanupCallbacks: Array<() => void> = [];
  private attachedDocuments = new WeakSet<Document>();
  private pageTurnRunning = false;
  private pendingPageTurn: "previous" | "next" | null = null;
  private pageTurnRunId = 0;
  private searchSession = new SearchSession();
  private themeObserver: MutationObserver | null = null;
  private layoutObserver: ResizeObserver | null = null;
  /** The part of the reader Obsidian mobile's navigation bar covers, as last applied (-1: not yet). */
  private bottomInset = -1;
  /** The book's printed page count from its note's `Duration` property, when it has one. */
  private pageCount: number | null = null;
  private layoutFrame: number | null = null;
  private wheelDelta = 0;
  private lastWheelTurnAt = 0;
  private selectionPageTurnGuardUntil = 0;
  private selectionPageTurnRunning = false;
  private selectionNavigationNoticeShown = false;
  private selectionTouchGestureActive = false;
  private nativeMenuTimer: number | null = null;
  private bookTitle = "ePub Reader";
  private bookAuthor = "";
  private fixedLayout = false;
  private loadedFileKey = "";

  constructor(leaf: WorkspaceLeaf, private readonly plugin: ReaderPluginHost) {
    super(leaf);
    this.navigation = true;
  }

  getViewType(): string {
    return OMNI_BOOK_READER_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.bookTitle || this.file?.basename || "ePub Reader";
  }

  getIcon(): string {
    return "book-open";
  }

  canAcceptExtension(extension: string): boolean {
    return extension.toLowerCase() === "epub";
  }

  async onOpen(): Promise<void> {
    await this.ensureFoliateRuntimeCompatibility();
    this.buildShell();
    if (!this.plugin.getReaderSettings().hasSeenReaderTutorial) {
      this.plugin.updateReaderSettings({ hasSeenReaderTutorial: true });
      window.setTimeout(() => this.openTutorial(), 250);
    }
    this.registerDomEvent(document, "keydown", (event: KeyboardEvent) => this.handleMobileHardwareKey(event), true);
    this.registerDomEvent(document, "fullscreenchange", () => this.handleFullscreenChange());
    this.themeObserver = new MutationObserver(() => this.applySettings());
    this.themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    this.watchBottomBar();
    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      if (this.file && file.basename === this.file.basename) this.refreshPageCount();
    }));
    if (this.file) void this.loadBook(this.file);
  }

  async onLoadFile(file: TFile): Promise<void> {
    if (!this.rootEl) this.buildShell();
    // FileView waits for this hook before revealing the leaf. Run the archive
    // work in the background so the loading state is visible immediately.
    void this.loadBook(file);
  }

  async onUnloadFile(_file: TFile): Promise<void> {
    await this.cleanupReader();
    void this.plugin.flushReadingSync();
  }

  async onClose(): Promise<void> {
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.layoutObserver?.disconnect();
    this.layoutObserver = null;
    if (this.layoutFrame !== null) window.cancelAnimationFrame(this.layoutFrame);
    this.layoutFrame = null;
    await this.cleanupReader();
    await this.plugin.store.flush();
    void this.plugin.flushReadingSync();
    this.contentEl.empty();
    this.rootEl = null;
  }

  /**
   * Keeps the reader's bottom controls above Obsidian mobile's navigation bar, which floats over the
   * bottom of the view: measures how much of the reader it covers into `--omni-navbar-inset`.
   */
  private updateBottomInset(): void {
    const root = this.rootEl;
    if (!root) return;
    let inset = 0;
    if (Platform.isMobile) {
      const bar = document.querySelector<HTMLElement>(".mobile-navbar");
      const visible = bar && bar.isShown() && window.getComputedStyle(bar).visibility !== "hidden";
      inset = coveredBottom(root.getBoundingClientRect(), visible ? bar.getBoundingClientRect() : null);
    }
    if (inset === this.bottomInset) return;
    this.bottomInset = inset;
    root.setCssProps({ "--omni-navbar-inset": `${inset}px` });
  }

  /**
   * Obsidian shows, hides and slides its mobile navigation bar on its own schedule (opening the app, tabs,
   * the keyboard, scrolling), so measure again whenever it changes, and once a second as a fallback.
   */
  private watchBottomBar(): void {
    if (!Platform.isMobile) return;
    const update = (): void => this.updateBottomInset();
    this.registerInterval(window.setInterval(update, 1000));
    this.registerDomEvent(window, "resize", update);
    this.registerDomEvent(document, "visibilitychange", update);
    this.registerDomEvent(document, "transitionend", update, true);
    this.registerEvent(this.app.workspace.on("layout-change", update));
    this.registerEvent(this.app.workspace.on("active-leaf-change", update));
    const observer = new MutationObserver(update);
    observer.observe(document.body, { attributes: true, attributeFilter: ["class", "style"] });
    const bar = document.querySelector(".mobile-navbar");
    if (bar) observer.observe(bar, { attributes: true, attributeFilter: ["class", "style"] });
    this.register(() => observer.disconnect());
  }

  applySettings(): void {
    this.updateBottomInset();
    const settings = this.plugin.getReaderSettings();
    this.rootEl?.setAttribute("data-reader-theme", settings.theme);
    this.rootEl?.setAttribute("data-width-mode", settings.widthMode);
    this.rootEl?.setAttribute("data-layout", settings.layout);
    this.rootEl?.setAttribute("data-density", settings.interfaceDensity);
    if (!settings.readerChromeAutoHide) this.revealChrome(false);
    if (!this.reader) return;
    const renderer = this.reader.renderer;
    if (!renderer) return;
    const viewportWidth = resolveViewportWidth(
      this.readingAreaEl?.getBoundingClientRect().width ?? 0,
      this.viewerEl?.getBoundingClientRect().width ?? 0,
      Boolean(this.rootEl?.hasClass("is-compact-reading-area")),
    );
    if (viewportWidth) {
      this.reader.setCssStyles({ width: `${viewportWidth}px`, maxWidth: "100%", minWidth: "0" });
      renderer.setCssStyles({ width: "100%", maxWidth: "100%", minWidth: "0" });
    }
    if (!this.fixedLayout) {
      applyReflowableLayout(renderer, settings, viewportWidth);
    }
  }

  toggleSidebar(): void {
    this.setSidebarOpen(!this.sidebarOpen);
  }

  openTutorial(): void {
    new ReaderTutorialModal(this.app).open();
  }

  toggleBookmark(): void {
    if (!this.bookState || !this.currentLocation.cfi) {
      new Notice("There is no reading position to bookmark yet");
      return;
    }
    const index = this.bookState.bookmarks.findIndex((item) => item.cfi === this.currentLocation.cfi);
    if (index >= 0) {
      const [removed] = this.bookState.bookmarks.splice(index, 1);
      if (removed) recordBookmarkDeletion(this.bookState, removed.id);
      new Notice("Bookmark removed");
    } else {
      const now = Date.now();
      this.bookState.bookmarks.unshift({
        id: createId("bookmark"),
        cfi: this.currentLocation.cfi,
        fraction: this.currentLocation.fraction ?? 0,
        chapter: this.currentChapter(),
        createdAt: now,
        updatedAt: now,
      });
      new Notice("Bookmark added");
    }
    this.plugin.store.markChanged(0);
    this.renderBookmarks();
    this.updateBookmarkButton();
  }

  /** Switches this book's note between headings by color and the quotes callout. */
  async changeNoteLayout(): Promise<void> {
    if (!this.bookState || !this.file) {
      new Notice("Open an EPUB first");
      return;
    }
    const state = this.bookState;
    const layout = await chooseNoteLayout(this.app, this.bookTitle || this.file.basename, state.noteLayout ?? null);
    if (!layout || state !== this.bookState) return;
    if (layout === "by-color") {
      const order = await this.plugin.chooseHeadingOrder(state, "Update note");
      if (order === null) return;
      if (order) state.colorOrder = order;
    }
    state.noteLayout = layout;
    state.noteSettingsUpdatedAt = Date.now();
    this.plugin.store.markChanged(0);
    if (await this.syncAnnotationDocuments()) new Notice("Note layout changed");
    else if (!this.plugin.store.runBackgroundTasks) new Notice(`Note layout saved. ${NOTES_ON_OTHER_DEVICE}`);
  }

  async exportAnnotations(): Promise<void> {
    if (!this.bookState || !this.file) {
      new Notice("Open an EPUB first");
      return;
    }
    if (!this.bookState.highlights.length) {
      new Notice("This book has no highlights to export");
      return;
    }
    if (this.bookState.noteLayout === "by-color") {
      const order = await this.plugin.chooseHeadingOrder(this.bookState, "Export");
      if (order === null) return;
      if (order) {
        this.bookState.colorOrder = order;
        this.bookState.noteSettingsUpdatedAt = Date.now();
      }
    }
    if (!this.plugin.store.runBackgroundTasks) {
      // This device leaves book notes to the background device: open the note as it is.
      const note = this.plugin.findBookNote(this.file);
      if (note) this.openAnnotationDocument(note.path);
      new Notice(NOTES_ON_OTHER_DEVICE);
      return;
    }
    if (!await this.syncAnnotationDocuments()) return;
    const path = this.bookState.annotationDocuments?.highlightPath;
    if (!path) {
      new Notice("Could not find the export document path");
      return;
    }
    this.openAnnotationDocument(path);
    new Notice("Highlights and notes exported");
  }

  async navigateToCfi(cfi: string): Promise<void> {
    if (!this.reader || !isValidCfi(cfi)) {
      new Notice("Could not open this EPUB annotation location");
      return;
    }
    if (!this.reader.resolveNavigation(cfi)) {
      new Notice("This CFI location is no longer valid");
      return;
    }
    await this.reader.select(cfi);
  }

  /** Reflects highlights, bookmarks, stats, and position that arrived from another device. */
  applySyncedChanges(change: AppliedBookChange): void {
    const reader = this.reader;
    if (!reader || !this.bookState || this.file?.path !== change.path) return;
    if (change.removedHighlights.length || change.addedHighlights.length) {
      void (async () => {
        for (const highlight of change.removedHighlights) {
          await reader.deleteAnnotation({ value: highlight.cfi }).catch(() => undefined);
        }
        for (const highlight of change.addedHighlights) {
          if (!highlight.stale) await reader.addAnnotation(annotationFor(highlight)).catch(() => undefined);
        }
      })();
      this.renderHighlights();
    }
    if (change.noteSettingsChanged) {
      this.renderSelectionColors();
      this.renderHighlights();
    }
    if (change.bookmarksChanged) {
      this.renderBookmarks();
      this.updateBookmarkButton();
    }
    if (change.statsChanged) this.updateReadingStatsText();
    const position = this.bookState.position;
    if (change.positionChanged && position && position.cfi !== this.currentLocation.cfi && !this.pendingSelection
      && reader.resolveNavigation(position.cfi)) {
      this.syncedPosition = { position: { ...position }, until: Date.now() + 3000 };
      this.passiveNavigationUntil = Date.now() + PASSIVE_NAVIGATION_MS;
      void Promise.resolve(reader.goTo(position.cfi)).then(() => {
        this.showLocalStatus("Moved to your latest reading position from another device");
      }).catch(() => {
        this.syncedPosition = null;
      });
    }
  }

  private buildShell(): void {
    this.activeTab = this.plugin.getReaderSettings().lastSidebarTab;
    this.contentEl.empty();
    this.contentEl.addClass("omni-book-reader-view-content");
    const root = this.contentEl.createDiv({ cls: "omni-book-reader", attr: { tabindex: "-1" } });
    this.rootEl = root;

    const header = root.createDiv({ cls: "omni-book-reader-header" });
    const sidebarToggle = iconButton(header, "panel-right", "Toggle reader sidebar");
    sidebarToggle.addEventListener("click", () => this.toggleSidebar());
    const headings = header.createDiv({ cls: "omni-book-reader-headings" });
    this.titleEl = headings.createDiv({ cls: "omni-book-reader-title", text: "ePub Reader" });
    this.chapterEl = headings.createDiv({ cls: "omni-book-reader-chapter", text: "Preparing book" });
    const headerActions = header.createDiv({ cls: "omni-book-reader-header-actions" });
    const search = iconButton(headerActions, "search", "Search this book");
    search.addEventListener("click", () => {
      this.setSidebarOpen(true);
      window.setTimeout(() => this.searchInputEl?.focus(), 0);
    });
    this.bookmarkButton = iconButton(headerActions, "bookmark", "Add or remove bookmark here");
    this.bookmarkButton.addEventListener("click", () => this.toggleBookmark());
    this.quickSettingsButton = iconButton(headerActions, "sliders-horizontal", "Reading appearance");
    this.quickSettingsButton.setAttribute("aria-expanded", "false");
    this.quickSettingsButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggleQuickSettings();
    });
    const more = iconButton(headerActions, "ellipsis", "More reader actions");
    more.addEventListener("click", (event) => this.openMoreMenu(event));
    this.quickSettingsEl = this.buildQuickSettings(root);

    const body = root.createDiv({ cls: "omni-book-reader-body" });
    this.sidebarEl = this.buildSidebar(body);
    this.sidebarBackdropEl = body.createDiv({ cls: "omni-book-reader-sidebar-backdrop" });
    this.sidebarBackdropEl.addEventListener("click", () => this.setSidebarOpen(false));

    const readingArea = body.createDiv({ cls: "omni-book-reader-reading-area" });
    this.readingAreaEl = readingArea;
    const previous = iconButton(readingArea, "chevron-left", "Previous page");
    previous.addClass("omni-book-reader-page-button", "is-previous");
    previous.addEventListener("click", () => this.queuePageTurn("previous"));
    this.viewerEl = readingArea.createDiv({ cls: "omni-book-reader-viewer" });
    this.showLoading("Preparing book…", 0.04);
    const next = iconButton(readingArea, "chevron-right", "Next page");
    next.addClass("omni-book-reader-page-button", "is-next");
    next.addEventListener("click", () => this.queuePageTurn("next"));

    const immersiveExit = readingArea.createEl("button", {
      cls: "omni-book-reader-immersive-exit",
      attr: { type: "button", "aria-label": "Exit immersive reading", title: "Exit immersive reading" },
    });
    setIcon(immersiveExit, "arrow-left");
    immersiveExit.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.toggleFocusMode(false);
    });
    const immersiveFooter = readingArea.createDiv({ cls: "omni-book-reader-immersive-footer", attr: { "aria-label": "Current reading position" } });
    this.immersiveLocationEl = immersiveFooter.createSpan({ text: "Locating" });

    const footer = root.createDiv({ cls: "omni-book-reader-footer", attr: { "aria-label": "Reading navigation" } });
    const footerPrevious = iconButton(footer, "chevron-left", "Previous page");
    footerPrevious.addClass("omni-book-reader-bottom-nav-button");
    footerPrevious.addEventListener("click", () => this.queuePageTurn("previous"));
    this.progressTextEl = footer.createSpan({ cls: "omni-book-reader-progress-text", text: "0%" });
    this.progressEl = footer.createEl("input", {
      cls: "omni-book-reader-progress",
      type: "range",
      attr: { min: "0", max: "1", step: "0.001", value: "0", "aria-label": "Reading progress" },
    });
    this.progressEl.addEventListener("input", () => {
      if (this.progressEl && this.progressTextEl) this.progressTextEl.setText(percentage(Number(this.progressEl.value)));
    });
    this.progressEl.addEventListener("change", () => {
      const value = Number(this.progressEl?.value ?? 0);
      void this.reader?.goToFraction(value);
    });
    this.locationTextEl = footer.createSpan({ cls: "omni-book-reader-location", text: "Not located" });
    this.pageButtonEl = footer.createEl("button", { cls: "omni-book-reader-page-jump-button", text: "Go to", attr: { type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" } });
    this.pageButtonEl.addEventListener("click", () => this.togglePageJump());
    const footerNext = iconButton(footer, "chevron-right", "Next page");
    footerNext.addClass("omni-book-reader-bottom-nav-button");
    footerNext.addEventListener("click", () => this.queuePageTurn("next"));
    this.readingStatsEl = footer.createSpan({ cls: "omni-book-reader-reading-stats", text: "This session 0 min" });
    this.pageJumpEl = this.buildPageJump(root);
    this.localStatusEl = root.createDiv({ cls: "omni-book-reader-local-status", attr: { role: "status", "aria-live": "polite" } });

    this.selectionToolbarEl = root.createDiv({ cls: "omni-book-reader-selection-toolbar" });
    this.selectionToolbarEl.setAttribute("role", "toolbar");
    this.selectionToolbarEl.setAttribute("aria-label", "Highlight color and actions");
    this.selectionColorsEl = this.selectionToolbarEl.createDiv({ cls: "omni-book-reader-selection-colors" });
    this.renderSelectionColors();
    // Same layout as PDF Annotator's toolbar: colors (tap to highlight), then tag, note, copy, define and
    // translate, then close. Tag and note highlight in the last color used. On phones and tablets the colors
    // and the actions are two rows, with close on the right.
    const selectionActions = this.selectionToolbarEl.createDiv({ cls: "omni-book-reader-selection-actions" });
    const addTags = iconButton(selectionActions, "tag", "Highlight and add tags");
    addTags.addEventListener("click", () => void this.commitHighlight(this.plugin.getReaderSettings().defaultHighlightColor, "highlight").then((highlight) => {
      if (highlight) this.openHighlightTags(highlight);
    }));
    const addNote = iconButton(selectionActions, "notebook-pen", "Highlight and add note");
    addNote.addEventListener("click", () => void this.commitHighlight(this.plugin.getReaderSettings().defaultHighlightColor, "highlight").then((highlight) => {
      if (highlight) this.openHighlightActions(highlight);
    }));
    const copy = iconButton(selectionActions, "copy", "Copy selected text");
    copy.addEventListener("click", () => void this.copySelection());
    const lookUp = iconButton(selectionActions, "book-a", "Define");
    lookUp.addEventListener("click", () => void this.lookUpSelection("define"));
    const translate = iconButton(selectionActions, "languages", "Translate");
    translate.addEventListener("click", () => void this.lookUpSelection("translate"));
    const cancelSelection = iconButton(this.selectionToolbarEl, "x", "Close");
    cancelSelection.addClass("omni-book-reader-selection-close");
    cancelSelection.addEventListener("click", () => this.clearPendingSelection());

    root.addEventListener("keydown", (event) => this.handleKeydown(event));
    root.addEventListener("pointerdown", () => { this.noteReadingActivity(); this.revealChrome(); });
    root.addEventListener("pointermove", () => this.revealChrome());
    root.addEventListener("focusin", () => this.revealChrome());
    readingArea.addEventListener("wheel", (event) => this.handleWheel(event), { passive: false });
    this.layoutObserver?.disconnect();
    this.layoutObserver = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? readingArea.clientWidth;
      root.toggleClass("is-compact-reading-area", width > 0 && width < 820);
      if (this.layoutFrame !== null) return;
      this.layoutFrame = window.requestAnimationFrame(() => {
        this.layoutFrame = null;
        this.applySettings();
      });
    });
    this.layoutObserver.observe(readingArea);
    this.bottomInset = -1;
    this.updateBottomInset();
    this.setSidebarOpen(this.sidebarOpen);
    this.activateTab(this.activeTab);
    this.applySettings();
  }

  private buildQuickSettings(parent: HTMLElement): HTMLElement {
    const panel = parent.createDiv({ cls: "omni-book-reader-quick-settings", attr: { "aria-label": "Reading appearance", role: "dialog" } });
    const header = panel.createDiv({ cls: "omni-book-reader-quick-settings-header" });
    header.createDiv({ cls: "omni-book-reader-quick-settings-title", text: "Reading appearance" });
    const close = iconButton(header, "x", "Close reading appearance");
    close.addEventListener("click", () => this.toggleQuickSettings(false));

    const presets = panel.createDiv({ cls: "omni-book-reader-appearance-presets", attr: { role: "group", "aria-label": "Typography presets" } });
    for (const [preset, label, patch] of [
      ["comfortable", "Comfort", { fontSizePercent: 100, lineHeight: 1.7, letterSpacing: 0.01, paragraphSpacing: 0.65, pageMargin: 48 }],
      ["compact", "Compact", { fontSizePercent: 95, lineHeight: 1.5, letterSpacing: 0, paragraphSpacing: 0.35, pageMargin: 32 }],
      ["large", "Large", { fontSizePercent: 125, lineHeight: 1.85, letterSpacing: 0.02, paragraphSpacing: 0.75, pageMargin: 40 }],
    ] as const) {
      const button = presets.createEl("button", { text: label, attr: { type: "button" } });
      button.toggleClass("is-active", this.plugin.getReaderSettings().readingPreset === preset);
      button.addEventListener("click", () => {
        this.plugin.updateReaderSettings({ ...patch, readingPreset: preset });
        this.rebuildQuickSettings(parent);
      });
    }

    const addRange = (
      label: string,
      min: number,
      max: number,
      step: number,
      read: () => number,
      format: (value: number) => string,
      update: (value: number) => void,
    ): void => {
      const row = panel.createDiv({ cls: "omni-book-reader-quick-range" });
      const heading = row.createDiv({ cls: "omni-book-reader-quick-range-heading" });
      heading.createSpan({ text: label });
      const valueEl = heading.createSpan({ cls: "omni-book-reader-quick-value", text: format(read()) });
      const input = row.createEl("input", {
        type: "range",
        attr: { min: String(min), max: String(max), step: String(step), value: String(read()), "aria-label": label },
      });
      input.disabled = this.fixedLayout;
      input.addEventListener("input", () => {
        const value = Number(input.value);
        valueEl.setText(format(value));
        update(value);
        this.plugin.updateReaderSettings({ readingPreset: "custom" });
      });
    };
    const get = (): ReaderSettings => this.plugin.getReaderSettings();
    addRange("Font size", 80, 180, 5, () => get().fontSizePercent, (value) => `${value}%`, (fontSizePercent) => this.plugin.updateReaderSettings({ fontSizePercent }));
    addRange("Line height", 1.2, 2.2, 0.05, () => get().lineHeight, (value) => value.toFixed(2), (lineHeight) => this.plugin.updateReaderSettings({ lineHeight }));
    addRange("Letter spacing", -0.02, 0.12, 0.01, () => get().letterSpacing, (value) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}`, (letterSpacing) => this.plugin.updateReaderSettings({ letterSpacing }));
    addRange("Paragraph spacing", 0, 1.2, 0.05, () => get().paragraphSpacing, (value) => value.toFixed(2), (paragraphSpacing) => this.plugin.updateReaderSettings({ paragraphSpacing }));
    addRange("Page margin", 0, 80, 4, () => get().pageMargin, (value) => String(value), (pageMargin) => this.plugin.updateReaderSettings({ pageMargin }));
    const layout = panel.createDiv({ cls: "omni-book-reader-quick-segments", attr: { role: "group", "aria-label": "Reading layout" } });
    layout.createSpan({ text: "Layout" });
    for (const [value, label] of [["paginated", "Pages"], ["scrolled", "Scroll"]] as const) {
      const button = layout.createEl("button", { text: label, attr: { type: "button" } });
      button.toggleClass("is-active", get().layout === value);
      button.disabled = this.fixedLayout;
      button.addEventListener("click", () => {
        this.plugin.updateReaderSettings({ layout: value });
        for (const candidate of Array.from(layout.querySelectorAll("button"))) candidate.toggleClass("is-active", candidate === button);
      });
    }

    const width = panel.createDiv({ cls: "omni-book-reader-quick-segments is-width-mode", attr: { role: "group", "aria-label": "Page width" } });
    width.createSpan({ text: "Page width" });
    for (const [value, label] of [["standard", "Standard"], ["wide", "Wide"], ["full", "Full"], ["edge", "Edge"]] as const) {
      const button = width.createEl("button", { text: label, attr: { type: "button" } });
      button.toggleClass("is-active", get().widthMode === value);
      button.disabled = this.fixedLayout;
      button.addEventListener("click", () => {
        this.plugin.updateReaderSettings({ widthMode: value });
        for (const candidate of Array.from(width.querySelectorAll("button"))) candidate.toggleClass("is-active", candidate === button);
      });
    }

    const actions = panel.createDiv({ cls: "omni-book-reader-quick-settings-actions" });
    const full = actions.createEl("button", { text: "Full settings", attr: { type: "button" } });
    full.addEventListener("click", () => new ReaderSettingsModal(this.app, this.plugin, this.fixedLayout).open());
    const reset = actions.createEl("button", { text: "Restore defaults", attr: { type: "button" } });
    reset.addEventListener("click", () => {
      this.plugin.updateReaderSettings({
        font: "obsidian",
        fontSizePercent: 100,
        lineHeight: 1.7,
        letterSpacing: 0.01,
        paragraphSpacing: 0.65,
        widthMode: "standard",
        contentWidth: 720,
        pageMargin: 48,
      });
      this.quickSettingsEl?.remove();
      this.quickSettingsEl = this.buildQuickSettings(parent);
      this.quickSettingsEl.addClass("is-open");
    });
    return panel;
  }

  private toggleQuickSettings(force?: boolean): void {
    this.quickSettingsOpen = force ?? !this.quickSettingsOpen;
    if (this.quickSettingsOpen) {
      this.closePageJump();
      if (this.pendingSelection) this.clearPendingSelection();
      this.uiState.open("appearance");
    } else {
      this.uiState.close("appearance");
    }
    this.quickSettingsEl?.toggleClass("is-open", this.quickSettingsOpen);
    this.quickSettingsButton?.toggleClass("is-active", this.quickSettingsOpen);
    this.quickSettingsButton?.setAttribute("aria-expanded", String(this.quickSettingsOpen));
  }

  private rebuildQuickSettings(parent: HTMLElement): void {
    this.quickSettingsEl?.remove();
    this.quickSettingsEl = this.buildQuickSettings(parent);
    this.quickSettingsEl.addClass("is-open");
    this.quickSettingsOpen = true;
  }

  private openMoreMenu(event: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) => item.setTitle("Export current chapter").setIcon("file-down").onClick(() => void this.exportCurrentChapter()));
    menu.addItem((item) => item.setTitle("Reading statistics").setIcon("chart-no-axes-column-increasing").onClick(() => this.openReadingStats()));
    menu.addItem((item) => item.setTitle(this.focusMode ? "Exit immersive reading" : "Immersive reading").setIcon("maximize").onClick(() => void this.toggleFocusMode()));
    menu.addItem((item) => item.setTitle("Full reader settings").setIcon("settings").onClick(() => new ReaderSettingsModal(this.app, this.plugin, this.fixedLayout).open()));
    menu.showAtMouseEvent(event);
  }

  private buildPageJump(parent: HTMLElement): HTMLElement {
    const popover = parent.createDiv({ cls: "omni-book-reader-page-jump", attr: { role: "dialog", "aria-label": "Go to reading position" } });
    popover.createDiv({ cls: "omni-book-reader-page-jump-title", text: "Go to reading position" });
    const input = popover.createEl("input", { type: "number", attr: { min: "1", step: "1", "aria-label": "Page number" } });
    const submit = popover.createEl("button", { cls: "mod-cta", text: "Go", attr: { type: "button" } });
    const go = (): void => {
      // With a printed page count (`Duration`), pages are printed pages, as on the page button.
      const total = this.pageCount ?? this.currentLocation.location?.total ?? 0;
      const requested = Math.round(Number(input.value));
      if (!this.reader || !total || !Number.isFinite(requested)) return;
      void this.reader.goToFraction(Math.min(1, Math.max(0, (requested - 1) / Math.max(1, total - 1))));
      this.closePageJump();
    };
    submit.addEventListener("click", go);
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") go(); });
    return popover;
  }

  private togglePageJump(): void {
    const open = !this.pageJumpEl?.hasClass("is-open");
    if (!open) return this.closePageJump();
    this.toggleQuickSettings(false);
    if (this.pendingSelection) this.clearPendingSelection();
    const total = this.currentLocation.location?.total ?? 0;
    const input = this.pageJumpEl?.querySelector<HTMLInputElement>("input");
    if (input) {
      input.max = String(Math.max(1, total));
      input.value = String(this.currentLocation.location?.current ?? 1);
    }
    this.pageJumpEl?.addClass("is-open");
    this.pageButtonEl?.setAttribute("aria-expanded", "true");
    this.uiState.open("page-jump");
    window.setTimeout(() => input?.focus(), 0);
  }

  private closePageJump(): void {
    this.pageJumpEl?.removeClass("is-open");
    this.pageButtonEl?.setAttribute("aria-expanded", "false");
    this.uiState.close("page-jump");
  }

  private revealChrome(schedule = true): void {
    if (this.chromeTimer !== null) window.clearTimeout(this.chromeTimer);
    this.chromeTimer = null;
    this.uiState.revealChrome();
    if (schedule && this.plugin.getReaderSettings().readerChromeAutoHide) {
      this.chromeTimer = window.setTimeout(() => {
        this.chromeTimer = null;
        this.uiState.hideChrome();
      }, 2200);
    }
  }

  private showLocalStatus(message: string, durationMs = 1800): void {
    if (this.localStatusTimer !== null) window.clearTimeout(this.localStatusTimer);
    this.localStatusEl?.setText(message);
    this.localStatusEl?.addClass("is-visible");
    this.localStatusTimer = window.setTimeout(() => {
      this.localStatusTimer = null;
      this.localStatusEl?.removeClass("is-visible");
    }, durationMs);
  }

  private buildSidebar(parent: HTMLElement): HTMLElement {
    const sidebar = parent.createEl("aside", { cls: "omni-book-reader-sidebar", attr: { "aria-label": "ePub Reader sidebar" } });
    // Laid out like PDF Annotator's panel header: tabs, then export and close. The book's title, cover and
    // progress are already shown in the reading area, so the sidebar does not repeat them.
    const header = sidebar.createDiv({ cls: "omni-book-reader-sidebar-header" });
    const tabs = header.createDiv({ cls: "omni-book-reader-tabs", attr: { role: "tablist" } });
    const definitions: Array<[SidebarTab, string]> = [
      ["toc", "Contents"],
      ["highlights", "Annotations"],
      ["bookmarks", "Bookmarks"],
    ];
    for (const [tab, label] of definitions) {
      const button = tabs.createEl("button", { cls: "omni-book-reader-tab", attr: { type: "button", role: "tab", "aria-label": label } });
      button.createSpan({ cls: "omni-book-reader-tab-label", text: label });
      const count = button.createSpan({ cls: "omni-book-reader-tab-count", text: "0" });
      this.tabCountEls.set(tab, count);
      button.addEventListener("click", () => this.activateTab(tab));
      this.tabButtons.set(tab, button);
    }
    this.sidebarExportButton = iconButton(header, "file-down", "Export highlights and notes");
    this.sidebarExportButton.addClass("omni-book-reader-sidebar-export");
    this.sidebarExportButton.addEventListener("click", () => void this.exportAnnotations());
    const closeSidebar = iconButton(header, "x", "Close sidebar");
    closeSidebar.addClass("omni-book-reader-sidebar-close");
    closeSidebar.addEventListener("click", () => this.setSidebarOpen(false));

    const searchBox = sidebar.createDiv({ cls: "omni-book-reader-sidebar-search" });
    const searchIcon = searchBox.createSpan();
    setIcon(searchIcon, "search");
    this.searchInputEl = searchBox.createEl("input", {
      type: "search",
      attr: { placeholder: "Search text…", "aria-label": "Search this book" },
    });
    this.searchInputEl.addEventListener("input", () => {
      this.activateTab(this.searchInputEl?.value.trim() ? "search" : "toc");
      this.scheduleSearch();
    });

    const panels = sidebar.createDiv({ cls: "omni-book-reader-panels" });
    this.tocPanelEl = this.createPanel(panels, "toc");
    const searchPanel = this.createPanel(panels, "search");
    this.searchStatusEl = searchPanel.createDiv({ cls: "omni-book-reader-search-status", text: "Enter a keyword to search" });
    this.searchResultsEl = searchPanel.createDiv({ cls: "omni-book-reader-search-results" });
    this.bookmarkPanelEl = this.createPanel(panels, "bookmarks");
    this.highlightPanelEl = this.createPanel(panels, "highlights");
    return sidebar;
  }

  private createPanel(parent: HTMLElement, tab: SidebarTab): HTMLElement {
    const panel = parent.createDiv({ cls: "omni-book-reader-panel", attr: { role: "tabpanel" } });
    panel.dataset.tab = tab;
    this.tabPanels.set(tab, panel);
    return panel;
  }

  private async loadBook(file: TFile): Promise<void> {
    await this.ensureFoliateRuntimeCompatibility();
    const fileKey = `${file.path}:${file.stat.size}:${file.stat.mtime}`;
    if (this.reader && this.loadedFileKey === fileKey) return;
    const generation = ++this.loadGeneration;
    await this.cleanupReader(false);
    if (generation !== this.loadGeneration || !this.viewerEl) return;
    this.showLoading(
      "Reading EPUB…",
      0.1,
      "Reading the file from the Obsidian vault",
    );

    try {
      const binaries = await readEpubBinaryCandidates(this.app.vault, file, {
        validate: isReadableEpubArchive,
        isCancelled: () => generation !== this.loadGeneration,
      });
      if (generation !== this.loadGeneration) return;
      let reader: FoliateViewElement | null = null;
      let openedSource: File | null = null;
      let lastOpenError: unknown;
      const timeout = bookLoadTimeout(file.stat.size);
      for (const [candidateIndex, binary] of binaries.entries()) {
        this.showLoading(
          "Checking book structure…",
          0.28,
          `Read path ${candidateIndex + 1} of ${binaries.length}`,
        );
        const source = new File([binary], file.name, {
          type: "application/epub+zip",
          lastModified: file.stat.mtime,
        });
        const candidate = this.viewerEl.createEl("foliate-view");
        candidate.addClass("omni-book-reader-foliate-view", "is-loading");
        let book: FoliateBook | null = null;
        let sanitizerCleanup: (() => void) | null = null;
        try {
          book = await withLoadTimeout(createEpubBook(binary, ({ phase, loaded, total }) => {
            if (generation !== this.loadGeneration) return;
            const ratio = total > 0 ? Math.min(1, loaded / total) : 0;
            this.showLoading(
              phase === "archive"
                ? "Unpacking EPUB…"
                : "Parsing book metadata…",
              phase === "archive" ? 0.3 + ratio * 0.24 : 0.56 + ratio * 0.08,
              phase === "archive" && total > 0
                ? `Checked ${loaded} of ${total} resources`
                : "Reading the table of contents and chapters",
            );
          }), timeout, () => {
            if (generation === this.loadGeneration) {
              this.showLoading(
                "This book is taking longer…",
                0.52,
                "Still parsing safely; keep this view open",
              );
            }
          });
          if (generation !== this.loadGeneration) {
            book.destroy?.();
            candidate.remove();
            return;
          }
          this.showLoading(
            "Creating reading pages…",
            0.7,
            "Starting the layout engine",
          );
          sanitizerCleanup = installPublicationSanitizer(book.transformTarget);
          await withLoadTimeout(candidate.open(book), timeout, () => {
            if (generation === this.loadGeneration) {
              this.showLoading(
                "Waiting for layout…",
                0.76,
                "Complex images or fonts may need more time",
              );
            }
          });
          reader = candidate;
          openedSource = source;
          this.cleanupCallbacks.push(sanitizerCleanup);
          sanitizerCleanup = null;
          break;
        } catch (error) {
          sanitizerCleanup?.();
          lastOpenError = error;
          candidate.close?.();
          book?.destroy?.();
          candidate.remove();
        }
      }
      if (!reader) {
        throw lastOpenError instanceof Error
          ? lastOpenError
          : new Error("Unable to open EPUB payload", { cause: lastOpenError });
      }
      if (generation !== this.loadGeneration) {
        reader.close?.();
        return;
      }
      this.reader = reader;
      if (generation !== this.loadGeneration) return;

      this.attachReaderEvents(reader);
      this.fixedLayout = Boolean(reader.isFixedLayout || reader.book.rendition?.layout === "pre-paginated");
      this.bookState = this.plugin.store.ensureBook(file.path, { size: file.stat.size, mtime: file.stat.mtime });
      this.startReadingStats();
      this.bookTitle = formatLanguageValue(reader.book.metadata?.title) || file.basename;
      this.bookAuthor = formatLanguageValue(reader.book.metadata?.author);
      this.titleEl?.setText(this.bookTitle);
      this.sidebarBookTitleEl?.setText(this.bookTitle);
      this.sidebarBookAuthorEl?.setText(this.bookAuthor || "Author not provided");
      this.sidebarCoverMarkEl?.setText(Array.from(this.bookTitle.trim())[0]?.toLocaleUpperCase("en-US") ?? "O");
      if (openedSource) void this.loadSidebarCover(reader, openedSource, generation);
      this.chapterEl?.setText("Locating…");
      this.renderToc(reader.book.toc ?? []);
      this.renderBookmarks();
      this.renderSelectionColors();
      this.renderHighlights();
      this.applySettings();

      this.refreshPageCount();
      this.showLoading(
        "Restoring reading position…",
        0.9,
        "Almost ready",
      );
      await withLoadTimeout(this.restorePosition(reader, this.bookState), timeout);
      if (generation !== this.loadGeneration) return;
      this.loadedFileKey = fileKey;
      reader.removeClass("is-loading");
      this.hideLoading();
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      console.error("[Omni Book Reader] Failed to open book", error);
      this.showLoadError(file, error);
    }
  }

  private async ensureFoliateRuntimeCompatibility(): Promise<void> {
    installBlobUrlRegistry();
    installDesktopFoliateIframeSandboxPatch(Platform.isMobile);
    installFoliateBlobIframePatch();
    await ensureFoliateViewModule();
  }

  private async loadSidebarCover(reader: FoliateViewElement, source: File, generation: number): Promise<void> {
    const coverEl = this.sidebarCoverEl;
    if (!coverEl) return;
    coverEl.removeClass("has-image");
    coverEl.querySelector("img")?.remove();
    if (this.sidebarCoverUrl) URL.revokeObjectURL(this.sidebarCoverUrl);
    this.sidebarCoverUrl = null;
    try {
      // Reuse the bookshelf's validated EPUB cover pipeline. It calls the
      // publication getCover() API first, then resolves XHTML cover pages.
      let blob = await extractEpubCover(source);
      if (!blob?.size) blob = await reader.book.getCover?.() ?? null;
      if (!blob?.size || generation !== this.loadGeneration || !coverEl.isConnected) return;
      const url = URL.createObjectURL(blob);
      this.sidebarCoverUrl = url;
      const image = coverEl.createEl("img");
      image.alt = `${this.bookTitle} cover`;
      image.decoding = "async";
      image.src = url;
      image.addEventListener("load", () => {
        if (generation === this.loadGeneration && image.isConnected) coverEl.addClass("has-image");
      }, { once: true });
      image.addEventListener("error", () => {
        image.remove();
        coverEl.removeClass("has-image");
        if (this.sidebarCoverUrl === url) {
          URL.revokeObjectURL(url);
          this.sidebarCoverUrl = null;
        }
      }, { once: true });
    } catch (error) {
      console.warn("[Omni Book Reader] Could not load reader sidebar cover", error);
    }
  }

  private attachReaderEvents(reader: FoliateViewElement): void {
    const footnotes = new FootnoteHandler();
    // Foliate's renderer says why it moved. Re-layouts (resize, fonts, settings) report "anchor" and must not
    // count as reading, or a device that merely shows a book would claim the newest position.
    const renderer = reader.renderer as unknown as EventTarget | undefined;
    const onRendererRelocate = (event: Event): void => {
      const reason = (event as CustomEvent<{ reason?: string }>).detail?.reason;
      if (isReadingMove(reason, Date.now() < this.passiveNavigationUntil)) this.readMovedSinceSave = true;
    };
    renderer?.addEventListener?.("relocate", onRendererRelocate);
    this.cleanupCallbacks.push(() => renderer?.removeEventListener?.("relocate", onRendererRelocate));
    const onRelocate = (event: Event): void => this.onRelocate((event as CustomEvent<FoliateLocation>).detail);
    const onLoad = (event: Event): void => {
      const detail = (event as CustomEvent<{ doc: Document; index: number }>).detail;
      this.attachDocumentEvents(detail.doc, detail.index);
    };
    const onCreateOverlay = (event: Event): void => {
      const index = (event as CustomEvent<{ index: number }>).detail.index;
      for (const highlight of this.bookState?.highlights.filter((item) => item.sectionIndex === index && !item.stale) ?? []) {
        void reader.addAnnotation(annotationFor(highlight)).catch((error) => {
          console.warn("[Omni Book Reader] Stored highlight could not be restored", error);
          highlight.stale = true;
          this.plugin.store.markChanged(0, "progress");
          this.renderHighlights();
        });
      }
    };
    const onDrawAnnotation = (event: Event): void => {
      const detail = (event as CustomEvent<{
        draw: (renderer: typeof Overlayer.highlight, options: { color: string }) => void;
        annotation: { color?: string; style?: HighlightStyle };
      }>).detail;
      const renderers: Record<HighlightStyle, typeof Overlayer.highlight> = {
        highlight: Overlayer.highlight,
        underline: Overlayer.underline,
        strikethrough: Overlayer.strikethrough,
        squiggly: Overlayer.squiggly,
      };
      detail.draw(renderers[detail.annotation.style ?? "highlight"], {
        color: detail.annotation.color ?? MARK_COLORS[0],
      });
    };
    const onShowAnnotation = (event: Event): void => {
      const value = (event as CustomEvent<{ value: string }>).detail.value;
      const highlight = this.bookState?.highlights.find((item) => item.cfi === value);
      if (highlight) this.openHighlightActions(highlight);
    };
    const onExternalLink = (event: Event): void => {
      event.preventDefault();
      const detail = (event as CustomEvent<{ href_?: string; a?: HTMLAnchorElement }>).detail;
      const href = detail.href_ ?? detail.a?.href;
      if (href && this.file) void this.app.workspace.openLinkText(href, this.file.path, true);
    };
    const onLink = (event: Event): void => {
      void Promise.resolve(footnotes.handle(reader.book, event)).catch((error) => {
        console.warn("[Omni Book Reader] Could not preview footnote", error);
      });
    };
    const onFootnoteRender = (event: Event): void => {
      const detail = (event as CustomEvent<{ view: FoliateViewElement; href: string }>).detail;
      new FootnotePreviewModal(this.app, detail.view, detail.href, async (href) => {
        await reader.goTo(href);
      }).open();
    };

    reader.addEventListener("relocate", onRelocate);
    reader.addEventListener("load", onLoad);
    reader.addEventListener("create-overlay", onCreateOverlay);
    reader.addEventListener("draw-annotation", onDrawAnnotation);
    reader.addEventListener("show-annotation", onShowAnnotation);
    reader.addEventListener("external-link", onExternalLink);
    reader.addEventListener("link", onLink);
    footnotes.addEventListener("render", onFootnoteRender);
    this.cleanupCallbacks.push(() => {
      reader.removeEventListener("relocate", onRelocate);
      reader.removeEventListener("load", onLoad);
      reader.removeEventListener("create-overlay", onCreateOverlay);
      reader.removeEventListener("draw-annotation", onDrawAnnotation);
      reader.removeEventListener("show-annotation", onShowAnnotation);
      reader.removeEventListener("external-link", onExternalLink);
      reader.removeEventListener("link", onLink);
      footnotes.removeEventListener("render", onFootnoteRender);
    });
  }

  private async restorePosition(reader: FoliateViewElement, state: BookState): Promise<void> {
    this.passiveNavigationUntil = Date.now() + PASSIVE_NAVIGATION_MS;
    const cfi = state.position?.cfi?.trim();
    if (cfi) {
      try {
        if (!reader.resolveNavigation(cfi)) throw new Error("Stored CFI cannot be resolved");
        await reader.goTo(cfi);
        return;
      } catch (error) {
        console.warn("[Omni Book Reader] Stored CFI could not be restored", error);
        new Notice("The saved location is no longer valid. Restoring by progress.");
      }
    }

    const fraction = state.position?.fraction;
    if (typeof fraction === "number" && Number.isFinite(fraction)) {
      try {
        await reader.goToFraction(Math.max(0, Math.min(1, fraction)));
        return;
      } catch (error) {
        console.warn("[Omni Book Reader] Progress position could not be restored", error);
      }
    }

    // Match Weave's final fallback: navigate the opened view directly instead
    // of re-running Foliate's init lifecycle after the renderer already exists.
    await reader.goToTextStart();
  }

  private attachDocumentEvents(document: Document, sectionIndex: number): void {
    if (this.attachedDocuments.has(document)) return;
    this.attachedDocuments.add(document);
    let selectionFrame: number | null = null;
    let selectionRetry: number | null = null;
    let selectionEdgeTurnTimer: number | null = null;
    let selectionEdgeTurnDirection: "previous" | "next" | null = null;
    let selectionEdgeTurnSource: SelectionPageTurnSource | null = null;
    let touchStartPoint: { x: number; y: number; time: number; target: Element | null } | null = null;
    let selectionTouchStartPoint: { x: number; y: number; time: number } | null = null;
    let touchInProgress = false;
    let selectingText = false;
    let touchStartedWithSelection = false;
    let suppressClickUntil = 0;
    const markSelectionInteraction = (duration = 900): void => {
      this.selectionPageTurnGuardUntil = Math.max(this.selectionPageTurnGuardUntil, Date.now() + duration);
    };
    const capture = (): void => {
      if (selectionFrame !== null) window.cancelAnimationFrame(selectionFrame);
      selectionFrame = window.requestAnimationFrame(() => {
        selectionFrame = null;
        this.captureSelection(document, sectionIndex);
      });
    };
    const cancelSelectionEdgeTurn = (): void => {
      if (selectionEdgeTurnTimer !== null) window.clearTimeout(selectionEdgeTurnTimer);
      selectionEdgeTurnTimer = null;
      selectionEdgeTurnDirection = null;
      selectionEdgeTurnSource = null;
    };
    const scheduleSelectionEdgeTurn = (
      point: { clientX: number },
      source: "touch-selection-edge" | "mouse-selection-edge",
    ): void => {
      const settings = this.plugin.getReaderSettings();
      const width = document.documentElement.clientWidth || document.body?.clientWidth || 0;
      const direction = !this.fixedLayout && settings.layout === "paginated"
        ? selectionEdgePageTurnDirection(point.clientX, width)
        : null;
      if (!direction) {
        cancelSelectionEdgeTurn();
        return;
      }
      if (selectionEdgeTurnDirection === direction && selectionEdgeTurnSource === source
        && selectionEdgeTurnTimer !== null) return;
      cancelSelectionEdgeTurn();
      selectionEdgeTurnDirection = direction;
      selectionEdgeTurnSource = source;
      selectionEdgeTurnTimer = window.setTimeout(() => {
        selectionEdgeTurnTimer = null;
        selectionEdgeTurnDirection = null;
        selectionEdgeTurnSource = null;
        if (this.blockPageTurnForSelection(source, document)) return;
        void this.turnPageWhileSelecting(direction);
      }, 500);
    };
    const pointerUp = (event: PointerEvent): void => {
      cancelSelectionEdgeTurn();
      this.noteReadingActivity();
      if (event.pointerType !== "touch") capture();
    };
    const pointerMove = (event: PointerEvent): void => {
      if (Platform.isMobile || event.pointerType !== "mouse" || this.selectionTouchGestureActive
        || event.buttons !== 1 || !this.hasNonCollapsedTextSelection(document)) {
        cancelSelectionEdgeTurn();
        return;
      }
      markSelectionInteraction();
      scheduleSelectionEdgeTurn(event, "mouse-selection-edge");
    };
    const touchStart = (event: TouchEvent): void => {
      touchInProgress = true;
      selectingText = false;
      touchStartedWithSelection = this.shouldBlockPageTurnForSelection(document);
      this.selectionTouchGestureActive = touchStartedWithSelection;
      if (touchStartedWithSelection) markSelectionInteraction();
      const touch = event.changedTouches.item(0);
      selectionTouchStartPoint = touchStartedWithSelection && touch ? {
        x: touch.clientX,
        y: touch.clientY,
        time: event.timeStamp,
      } : null;
      touchStartPoint = !touchStartedWithSelection && event.touches.length === 1 && touch
        && this.canUseDocumentPageTurn(event.target as Element | null, document) ? {
        x: touch.clientX,
        y: touch.clientY,
        time: event.timeStamp,
        target: event.target as Element | null,
      } : null;
    };
    const touchMove = (event: TouchEvent): void => {
      if (event.touches.length !== 1) {
        cancelSelectionEdgeTurn();
        return;
      }
      const selection = document.defaultView?.getSelection?.() ?? document.getSelection?.();
      const hasCurrentSelection = Boolean(selection && !selection.isCollapsed);
      if (hasCurrentSelection) {
        selectingText = true;
        this.selectionTouchGestureActive = true;
        touchStartPoint = null;
        markSelectionInteraction();
      }

      // Keep the whole mobile selection-handle gesture away from Foliate's
      // touch paginator. The native range can collapse while a handle moves,
      // so this guard must use the gesture state as well as the current range.
      if (shouldConsumeTouchSelectionMove(
        this.selectionTouchGestureActive || touchStartedWithSelection || selectingText,
        hasCurrentSelection,
      )) {
        cancelSelectionEdgeTurn();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      cancelSelectionEdgeTurn();
      if (!touchStartPoint) return;
      if (Date.now() <= this.selectionPageTurnGuardUntil) return;
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    const touchEnd = (event: TouchEvent): void => {
      cancelSelectionEdgeTurn();
      this.noteReadingActivity();
      const start = touchStartPoint;
      const selectionStart = selectionTouchStartPoint;
      const touch = event.changedTouches.item(0);
      const selectionEnd = selectionStart && touch ? {
        x: touch.clientX,
        y: touch.clientY,
        time: event.timeStamp,
      } : null;
      const attemptedSelectionPageTurn = Boolean(selectionStart && selectionEnd
        && (isPageTurnTap(selectionStart, selectionEnd)
          || swipePageTurnDirection(selectionStart, selectionEnd)));
      touchStartPoint = null;
      selectionTouchStartPoint = null;
      const selection = document.defaultView?.getSelection?.() ?? document.getSelection?.();
      const hasTextSelection = isTextSelectionGesture(
        touchStartedWithSelection,
        selectingText,
        Boolean(selection && !selection.isCollapsed),
        this.selectionTouchGestureActive || this.shouldBlockPageTurnForSelection(document),
      );
      touchStartedWithSelection = false;
      selectingText = false;
      if (hasTextSelection) this.scheduleNativeMenuDismissal(document);
      if (!start || !touch) {
        if (hasTextSelection) {
          if (attemptedSelectionPageTurn) this.blockPageTurnForSelection("ordinary", document, event);
          markSelectionInteraction();
          suppressClickUntil = event.timeStamp + 700;
          event.stopPropagation();
          event.stopImmediatePropagation();
        }
        this.selectionTouchGestureActive = false;
        touchInProgress = false;
        capture();
        return;
      }
      this.selectionTouchGestureActive = false;
      touchInProgress = false;
      const end = {
        x: touch.clientX,
        y: touch.clientY,
        time: event.timeStamp,
      };
      if (shouldSuppressTouchPageTurn(start, end, hasTextSelection)) {
        markSelectionInteraction();
        suppressClickUntil = event.timeStamp + 700;
        capture();
        if (selectionRetry !== null) window.clearTimeout(selectionRetry);
        selectionRetry = window.setTimeout(() => {
          selectionRetry = null;
          capture();
        }, 140);
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      const swipeDirection = swipePageTurnDirection(start, end);
      const handled = swipeDirection
        ? (this.queuePageTurn(swipeDirection), true)
        : isPageTurnTap(start, end) && (
          this.openHighlightAtPoint(document, touch.clientX, touch.clientY)
          || this.handleDocumentTap(touch.clientX, start.target, document)
        );
      if (handled) {
        suppressClickUntil = event.timeStamp + 700;
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (end.time - start.time <= 550) suppressClickUntil = event.timeStamp + 700;
      capture();
      if (selectionRetry !== null) window.clearTimeout(selectionRetry);
      selectionRetry = window.setTimeout(() => {
        selectionRetry = null;
        capture();
      }, 140);
    };
    const touchCancel = (): void => {
      cancelSelectionEdgeTurn();
      touchStartPoint = null;
      selectionTouchStartPoint = null;
      touchStartedWithSelection = false;
      selectingText = false;
      touchInProgress = false;
      this.selectionTouchGestureActive = false;
    };
    const selectStart = (): void => {
      if (!this.pendingSelection) this.selectionNavigationNoticeShown = false;
      selectingText = true;
      if (touchInProgress) this.selectionTouchGestureActive = true;
      touchStartPoint = null;
      markSelectionInteraction(850);
      capture();
    };
    const selectionChange = (event: Event): void => {
      if (this.hasActiveReaderSelection(document)) markSelectionInteraction(850);
      capture();
      // Foliate treats touch pointerdown as mouse selection and schedules its
      // own prev/next from selectionchange, bypassing our navigation lock.
      // Capture phase runs before its document listener, even when registered
      // later. Do not preventDefault: Android must still adjust native handles.
      if (Platform.isMobile && !this.fixedLayout && this.plugin.getReaderSettings().layout === "paginated") {
        event.stopImmediatePropagation();
      }
    };
    const keyDown = (event: KeyboardEvent): void => {
      this.noteReadingActivity();
      this.handleMobileHardwareKey(event);
      this.handleKeydown(event);
    };
    const keyUp = (): void => {
      this.noteReadingActivity();
      capture();
    };
    const wheel = (event: WheelEvent): void => this.handleWheel(event);
    const click = (event: MouseEvent): void => {
      if (event.timeStamp <= suppressClickUntil) return;
      const target = event.target as Element | null;
      const image = target?.closest?.("img");
      if (image) {
        const source = image.currentSrc || image.src || image.getAttribute("src") || "";
        if (!source.startsWith("blob:") && !source.startsWith("data:")) return;
        event.preventDefault();
        event.stopPropagation();
        this.openImagePreview(source, image.getAttribute("alt") ?? "");
        return;
      }
      if (event.defaultPrevented || event.button !== 0 || event.detail === 0) return;
      const clickedInsideSelection = Boolean(
        target && this.pendingSelection?.selection.containsNode(target, true),
      );
      if (shouldDismissSelectionOnClick(Boolean(this.pendingSelection), clickedInsideSelection)) {
        this.clearPendingSelection();
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (this.openHighlightAtPoint(document, event.clientX, event.clientY)) {
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (!this.handleDocumentTap(event.clientX, target, document)) return;
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    document.addEventListener("pointerup", pointerUp);
    document.addEventListener("pointermove", pointerMove);
    document.addEventListener("mouseup", capture);
    document.addEventListener("touchstart", touchStart, { capture: true, passive: true });
    document.addEventListener("touchmove", touchMove, { capture: true, passive: false });
    document.addEventListener("touchend", touchEnd, { capture: true, passive: false });
    document.addEventListener("touchcancel", touchCancel, true);
    document.addEventListener("selectstart", selectStart, true);
    document.addEventListener("selectionchange", selectionChange, true);
    document.addEventListener("keydown", keyDown, true);
    document.addEventListener("keyup", keyUp);
    document.addEventListener("wheel", wheel, { passive: false });
    document.addEventListener("click", click, true);
    this.cleanupCallbacks.push(() => {
      this.attachedDocuments.delete(document);
      if (selectionFrame !== null) window.cancelAnimationFrame(selectionFrame);
      if (selectionRetry !== null) window.clearTimeout(selectionRetry);
      cancelSelectionEdgeTurn();
      this.selectionTouchGestureActive = false;
      touchInProgress = false;
      document.removeEventListener("pointerup", pointerUp);
      document.removeEventListener("pointermove", pointerMove);
      document.removeEventListener("mouseup", capture);
      document.removeEventListener("touchstart", touchStart, true);
      document.removeEventListener("touchmove", touchMove, true);
      document.removeEventListener("touchend", touchEnd, true);
      document.removeEventListener("touchcancel", touchCancel, true);
      document.removeEventListener("selectstart", selectStart, true);
      document.removeEventListener("selectionchange", selectionChange, true);
      document.removeEventListener("keydown", keyDown, true);
      document.removeEventListener("keyup", keyUp);
      document.removeEventListener("wheel", wheel);
      document.removeEventListener("click", click, true);
    });
  }

  private canUseDocumentPageTurn(target: Element | null, document: Document): boolean {
    if (!this.reader || !this.plugin.getReaderSettings().tapToTurnPages) return false;
    if (!this.fixedLayout && this.plugin.getReaderSettings().layout !== "paginated") return false;
    if (target?.closest?.(
      "a, button, input, textarea, select, option, label, summary, details, img, svg, video, audio, iframe, [contenteditable='true'], [role='button'], [role='link']",
    )) return false;
    return !this.shouldBlockPageTurnForSelection(document);
  }

  private hasNonCollapsedTextSelection(document: Document | null | undefined): boolean {
    const selection = document?.defaultView?.getSelection?.() ?? document?.getSelection?.();
    return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.toString().trim());
  }

  private hasActiveReaderSelection(preferredDocument?: Document | null): boolean {
    if (this.hasNonCollapsedTextSelection(preferredDocument)) return true;
    for (const content of this.reader?.renderer?.getContents?.() ?? []) {
      if (content.doc !== preferredDocument && this.hasNonCollapsedTextSelection(content.doc)) return true;
    }
    return false;
  }

  private shouldBlockPageTurnForSelection(preferredDocument?: Document | null): boolean {
    return this.selectionPageTurnDecision("ordinary", preferredDocument).blocked;
  }

  private selectionPageTurnDecision(
    source: SelectionPageTurnSource,
    preferredDocument?: Document | null,
  ): ReturnType<typeof decideSelectionPageTurn> {
    return decideSelectionPageTurn({
      source,
      hasActiveSelection: this.hasActiveReaderSelection(preferredDocument),
      hasPendingSelection: Boolean(this.pendingSelection),
      hasSelectionGesture: this.selectionTouchGestureActive,
      now: Date.now(),
      guardedUntil: this.selectionPageTurnGuardUntil,
      noticeAlreadyShown: this.selectionNavigationNoticeShown,
    });
  }

  private blockPageTurnForSelection(
    source: SelectionPageTurnSource,
    preferredDocument?: Document | null,
    event?: Event,
  ): boolean {
    const decision = this.selectionPageTurnDecision(source, preferredDocument);
    if (!decision.blocked) return false;
    if (event?.cancelable) event.preventDefault();
    event?.stopPropagation();
    event?.stopImmediatePropagation();
    if (decision.notify) {
      this.selectionNavigationNoticeShown = true;
      this.showLocalStatus("Save or cancel the current selection first");
    }
    return true;
  }

  private openHighlightAtPoint(document: Document, clientX: number, clientY: number): boolean {
    const selection = document.defaultView?.getSelection?.() ?? document.getSelection?.();
    if (selection && !selection.isCollapsed) return false;
    const value = annotationValueAtPoint(this.reader?.renderer, document, clientX, clientY);
    const highlight = this.bookState?.highlights.find((item) => item.cfi === value);
    if (!highlight) return false;
    this.openHighlightActions(highlight);
    return true;
  }

  private handleDocumentTap(clientX: number, target: Element | null, document: Document): boolean {
    if (!this.canUseDocumentPageTurn(target, document)) return false;
    const viewerRect = this.viewerEl?.getBoundingClientRect();
    if (!viewerRect?.width) return false;
    const frame = document.defaultView?.frameElement as { getBoundingClientRect?: () => DOMRect } | null;
    const frameLeft = frame?.getBoundingClientRect?.().left ?? viewerRect.left;
    const direction = tapPageTurnDirection(frameLeft + clientX - viewerRect.left, viewerRect.width);
    if (!direction) return false;
    this.noteReadingActivity();
    this.queuePageTurn(direction);
    return true;
  }

  private queuePageTurn(direction: "previous" | "next"): void {
    if (!this.reader) return;
    if (this.blockPageTurnForSelection("ordinary")) return;
    if (this.pageTurnRunning) {
      this.pendingPageTurn = direction;
      return;
    }
    const runId = ++this.pageTurnRunId;
    this.pageTurnRunning = true;
    const run = async (): Promise<void> => {
      let currentDirection: "previous" | "next" | null = direction;
      try {
        while (currentDirection && runId === this.pageTurnRunId) {
          const reader = this.reader;
          const generation = this.loadGeneration;
          if (!reader) break;
          this.pendingPageTurn = null;
          await (currentDirection === "next" ? reader.goRight() : reader.goLeft());
          if (reader !== this.reader || generation !== this.loadGeneration) break;
          currentDirection = this.pendingPageTurn;
        }
      } catch (error) {
        console.warn("[Omni Book Reader] Could not turn the page", error);
      } finally {
        if (runId === this.pageTurnRunId) {
          this.pageTurnRunning = false;
          this.pendingPageTurn = null;
        }
      }
    };
    void run();
  }

  private async turnPageWhileSelecting(direction: "previous" | "next"): Promise<void> {
    const reader = this.reader;
    const pending = this.pendingSelection;
    if (!reader || !pending || this.selectionPageTurnRunning || this.pageTurnRunning) return;
    this.selectionPageTurnRunning = true;
    this.selectionPageTurnGuardUntil = Math.max(this.selectionPageTurnGuardUntil, Date.now() + 1400);
    try {
      if (pageTurnCrossesSection(
        direction,
        reader.book.dir ?? "ltr",
        reader.renderer.page,
        reader.renderer.pages,
      )) {
        this.showLocalStatus("Chapter boundary reached. Save this highlight before selecting the next chapter.");
        return;
      }
      await (direction === "next" ? reader.goRight() : reader.goLeft());
      if (reader !== this.reader || pending !== this.pendingSelection) return;
      const content = reader.renderer.getContents?.()[0];
      if (!content || content.index !== pending.sectionIndex) {
        await reader.select(pending.cfi);
        const restored = reader.renderer.getContents?.()[0];
        if (restored?.index === pending.sectionIndex) this.captureSelection(restored.doc, restored.index);
        this.showLocalStatus("Chapter boundary reached. Save this highlight before selecting the next chapter.");
        return;
      }
      const selection = content.doc.defaultView?.getSelection?.() ?? content.doc.getSelection?.();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) await reader.select(pending.cfi);
      this.captureSelection(content.doc, content.index);
    } catch (error) {
      console.warn("[Omni Book Reader] Could not turn the page while selecting", error);
      this.showLocalStatus("Could not continue the selection across pages");
    } finally {
      this.selectionPageTurnRunning = false;
    }
  }

  async exportCurrentChapter(): Promise<void> {
    if (!this.reader || !this.file || !this.bookState) {
      new Notice("Open an EPUB first");
      return;
    }
    const resolvedIndex = this.currentLocation.cfi
      ? this.reader.resolveNavigation(this.currentLocation.cfi)?.index
      : undefined;
    const contents = this.reader.renderer.getContents?.() ?? [];
    const content = contents.find((item) => item.index === resolvedIndex) ?? contents[0];
    if (!content) {
      new Notice("The current chapter has not finished loading");
      return;
    }
    try {
      const path = await exportChapterMarkdown({
        vault: this.app.vault,
        sourceFile: this.file,
        document: content.doc,
        sectionIndex: content.index,
        chapter: this.currentChapter(),
        bookTitle: this.bookTitle,
        author: this.bookAuthor,
        vaultName: this.app.vault.getName(),
        highlights: this.bookState.highlights,
      });
      await this.app.workspace.openLinkText(path, this.file.path, false);
      new Notice("Current chapter exported as Markdown");
    } catch (error) {
      console.error("[Omni Book Reader] Chapter export failed", error);
      new Notice(error instanceof Error
        ? `Chapter export failed: ${error.message}`
        : "Chapter export failed");
    }
  }

  private openImagePreview(source: string, alt: string): void {
    if (!this.file) return;
    new ImagePreviewModal(this.app, source, alt, async (blob) => {
      const parent = this.file?.parent?.path ?? "";
      const folder = `${parent}/${this.file?.basename ?? "EPUB"}/Images`;
      const base = safeFileName(alt || `${this.currentChapter()}-${Date.now()}`, "book-image");
      const extension = extensionForBlob(blob, source);
      let path = `${folder}/${base}.${extension}`;
      let suffix = 2;
      while (this.app.vault.getAbstractFileByPath(path)) {
        path = `${folder}/${base}-${suffix}.${extension}`;
        suffix += 1;
      }
      await saveBlobToVault(this.app.vault, path, blob);
      return path;
    }).open();
  }

  async toggleFocusMode(force?: boolean): Promise<void> {
    const enabled = force ?? !this.focusMode;
    if (enabled === this.focusMode) return;
    this.focusMode = enabled;
    this.rootEl?.toggleClass("is-focus-mode", enabled);
    this.focusButton?.toggleClass("is-active", enabled);
    document.body.classList.toggle("omni-book-reader-immersive-mode", enabled);
    document.documentElement.classList.toggle("omni-book-reader-immersive-mode", enabled);
    if (!enabled) {
      this.setSidebarOpen(this.sidebarOpenBeforeFocus);
      if (this.ownsFullscreen && document.fullscreenElement) {
        this.ownsFullscreen = false;
        try { await document.exitFullscreen?.(); }
        catch (error) { console.warn("[Omni Book Reader] Could not exit fullscreen", error); }
      }
      window.requestAnimationFrame(() => this.applySettings());
      return;
    }
    this.sidebarOpenBeforeFocus = this.sidebarOpen;
    this.setSidebarOpen(false);
    this.rootEl?.focus({ preventScroll: true });
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.();
      this.ownsFullscreen = document.fullscreenElement === document.documentElement;
    } catch (error) {
      this.ownsFullscreen = false;
      console.warn("[Omni Book Reader] Fullscreen API unavailable; using immersive overlay", error);
    }
    window.requestAnimationFrame(() => this.applySettings());
  }

  private handleFullscreenChange(): void {
    if (!document.fullscreenElement && this.focusMode && this.ownsFullscreen) {
      this.ownsFullscreen = false;
      this.focusMode = false;
      this.rootEl?.removeClass("is-focus-mode");
      this.focusButton?.removeClass("is-active");
      document.body.classList.remove("omni-book-reader-immersive-mode");
      document.documentElement.classList.remove("omni-book-reader-immersive-mode");
      this.setSidebarOpen(this.sidebarOpenBeforeFocus);
    }
    window.requestAnimationFrame(() => this.applySettings());
  }

  private captureSelection(document: Document, sectionIndex: number): void {
    if (!this.reader) return;
    const selection = document.defaultView?.getSelection?.() ?? document.getSelection?.();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      if (this.pendingSelection) {
        if (this.selectionClearTimer !== null) window.clearTimeout(this.selectionClearTimer);
        this.selectionClearTimer = window.setTimeout(() => {
          this.selectionClearTimer = null;
          const current = document.defaultView?.getSelection?.() ?? document.getSelection?.();
          if (!current || current.rangeCount === 0 || current.isCollapsed) this.clearPendingSelection(false);
        }, 300);
      } else {
        this.clearPendingSelection(false);
      }
      return;
    }
    if (this.selectionClearTimer !== null) window.clearTimeout(this.selectionClearTimer);
    this.selectionClearTimer = null;
    const text = selection.toString().replace(/\s+/g, " ").trim();
    if (!text) return;
    if (text.length > 10000) {
      new Notice("A highlight cannot exceed 10,000 characters");
      this.clearPendingSelection();
      return;
    }
    try {
      const range = selection.getRangeAt(0).cloneRange();
      const cfi = this.reader.getCFI(sectionIndex, range);
      this.pendingSelection = { cfi, text, sectionIndex, selection };
      this.lastSelection = { pending: this.pendingSelection, at: Date.now() };
      this.selectionToolbarEl?.addClass("is-visible");
      this.uiState.open("selection");
      this.positionSelectionToolbar(range, document);
    } catch (error) {
      console.warn("[Omni Book Reader] Could not create CFI for selection", error);
      this.clearPendingSelection();
    }
  }

  /** `remember` makes `color` the last color used (for tag and note). */
  private async commitHighlight(color: HighlightColor, style: HighlightStyle, remember = true): Promise<ReaderHighlight | null> {
    if (!this.pendingSelection || !this.bookState || !this.reader) return null;
    const pending = this.plugin.getReaderSettings().connectAdjacentHighlights
      ? this.connectAdjacentHighlights(this.pendingSelection, color, style)
      : { cfi: this.pendingSelection.cfi, text: this.pendingSelection.text, sectionIndex: this.pendingSelection.sectionIndex, connected: [] };
    const existing = pending.connected[0];
    for (const highlight of pending.connected) {
      await this.reader.deleteAnnotation({ value: highlight.cfi });
    }
    if (pending.connected.length) {
      const connected = new Set(pending.connected);
      this.bookState.highlights = this.bookState.highlights.filter((item) => !connected.has(item));
      // The first connected highlight lives on as the merged one; the others are deleted.
      for (const merged of pending.connected.slice(1)) recordHighlightDeletion(this.bookState, merged.id);
    }
    let saved: ReaderHighlight;
    if (existing) {
      existing.cfi = pending.cfi;
      existing.color = color;
      existing.style = style;
      existing.text = pending.text;
      existing.page ??= this.currentPageLabel() || undefined;
      if (!existing.page) delete existing.page;
      existing.tags = Array.from(new Set(pending.connected.flatMap((item) => item.tags)));
      const notes = Array.from(new Set(pending.connected
        .map((item) => item.note?.trim())
        .filter((note): note is string => Boolean(note))));
      if (notes.length) {
        existing.note = notes.join("\n\n");
        existing.noteUpdatedAt = Math.max(...pending.connected.map((item) => item.noteUpdatedAt ?? 0));
      } else {
        delete existing.note;
        delete existing.noteUpdatedAt;
      }
      markHighlightEdited(existing);
      this.bookState.highlights.unshift(existing);
      await this.reader.addAnnotation(annotationFor(existing));
      saved = existing;
    } else {
      const highlight: ReaderHighlight = {
        id: createId("highlight"),
        cfi: pending.cfi,
        text: pending.text,
        chapter: this.currentChapter(),
        color,
        style,
        tags: [],
        sectionIndex: pending.sectionIndex,
        createdAt: Date.now(),
      };
      markHighlightEdited(highlight, highlight.createdAt);
      const page = this.currentPageLabel();
      if (page) highlight.page = page;
      this.bookState.highlights.unshift(highlight);
      await this.reader.addAnnotation(annotationFor(highlight));
      saved = highlight;
    }
    this.plugin.store.markChanged(0);
    await this.syncAnnotationDocuments();
    this.renderHighlights();
    this.clearPendingSelection();
    if (remember) this.plugin.updateReaderSettings({ defaultHighlightColor: color, defaultHighlightStyle: style });
    return saved;
  }

  private positionSelectionToolbar(range: Range, document: Document): void {
    if (Platform.isMobile || !this.selectionToolbarEl || !this.rootEl) return;
    const frame = document.defaultView?.frameElement;
    if (!(frame instanceof HTMLElement)) return;
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const visibleRects = Array.from(range.getClientRects()).filter((rect) => (
      rect.right > 0 && rect.left < viewportWidth && rect.bottom > 0 && rect.top < viewportHeight
    ));
    const selectionRect = visibleRects.length ? {
      left: Math.max(0, Math.min(...visibleRects.map((rect) => rect.left))),
      right: Math.min(viewportWidth, Math.max(...visibleRects.map((rect) => rect.right))),
      top: Math.max(0, Math.min(...visibleRects.map((rect) => rect.top))),
      bottom: Math.min(viewportHeight, Math.max(...visibleRects.map((rect) => rect.bottom))),
    } : range.getBoundingClientRect();
    const selectionWidth = selectionRect.right - selectionRect.left;
    const frameRect = frame.getBoundingClientRect();
    const rootRect = this.rootEl.getBoundingClientRect();
    window.requestAnimationFrame(() => {
      const toolbar = this.selectionToolbarEl;
      if (!toolbar?.isConnected) return;
      const width = toolbar.offsetWidth;
      const height = toolbar.offsetHeight;
      const center = frameRect.left - rootRect.left + selectionRect.left + selectionWidth / 2;
      const left = Math.min(rootRect.width - width / 2 - 10, Math.max(width / 2 + 10, center));
      const above = frameRect.top - rootRect.top + selectionRect.top - height - 12;
      const top = above > 8 ? above : frameRect.top - rootRect.top + selectionRect.bottom + 12;
      toolbar.setCssStyles({ left: `${left}px`, top: `${Math.min(rootRect.height - height - 10, Math.max(8, top))}px`, bottom: "auto" });
    });
  }

  private connectAdjacentHighlights(
    pending: PendingSelection,
    color: HighlightColor,
    style: HighlightStyle,
  ): { cfi: string; text: string; sectionIndex: number; connected: ReaderHighlight[] } {
    const fallback = {
      cfi: pending.cfi,
      text: pending.text,
      sectionIndex: pending.sectionIndex,
      connected: this.bookState?.highlights.filter((item) => item.cfi === pending.cfi) ?? [],
    };
    const document = pending.selection.anchorNode?.ownerDocument;
    if (!document || !this.reader || !this.bookState || !pending.selection.rangeCount) return fallback;

    const candidates = this.bookState.highlights
      .filter((item) => !item.stale && item.sectionIndex === pending.sectionIndex)
      .filter((item) => item.cfi === pending.cfi || (item.color === color && item.style === style))
      .sort((left, right) => Number(right.cfi === pending.cfi) - Number(left.cfi === pending.cfi))
      .flatMap((item) => {
        const navigation = this.reader?.resolveNavigation(item.cfi);
        if (navigation?.index !== pending.sectionIndex || typeof navigation.anchor !== "function") return [];
        const anchor = navigation.anchor as (ownerDocument: Document) => unknown;
        const range = anchor(document);
        return isDomRange(range) ? [{ value: item, range }] : [];
      });

    const connection = connectAdjacentHighlightRanges(
      pending.selection.getRangeAt(0),
      candidates,
    );
    if (!connection.connected.length) return fallback;
    const text = connection.range.toString().replace(/\s+/g, " ").trim();
    const notes = Array.from(new Set(connection.connected
      .map((item) => item.note?.trim())
      .filter((note): note is string => Boolean(note))));
    if (!text || text.length > 10000 || notes.join("\n\n").length > 20000) return fallback;

    try {
      return {
        cfi: this.reader.getCFI(pending.sectionIndex, connection.range),
        text,
        sectionIndex: pending.sectionIndex,
        connected: connection.connected,
      };
    } catch (error) {
      console.warn("[Omni Book Reader] Could not connect adjacent highlights", error);
      return fallback;
    }
  }

  private async deleteHighlight(highlight: ReaderHighlight): Promise<void> {
    if (!this.bookState) return;
    const index = this.bookState.highlights.findIndex((item) => item.id === highlight.id);
    if (index < 0) return;
    this.bookState.highlights.splice(index, 1);
    recordHighlightDeletion(this.bookState, highlight.id);
    await this.reader?.deleteAnnotation({ value: highlight.cfi });
    this.plugin.store.markChanged(0);
    await this.syncAnnotationDocuments();
    this.renderHighlights();
    this.showLocalStatus("Highlight deleted");
  }

  private openHighlightActions(highlight: ReaderHighlight): void {
    new HighlightActionsModal(
      this.app,
      highlight,
      this.colorChoices([highlight.color]),
      async (edit) => this.saveHighlightEdit(highlight, edit),
      async () => this.deleteHighlight(highlight),
    ).open();
  }

  /** Copies the selected text and clears the selection. */
  private async copySelection(): Promise<void> {
    const recent = this.lastSelection && Date.now() - this.lastSelection.at < RECENT_SELECTION_MS ? this.lastSelection.pending : null;
    const text = (this.pendingSelection ?? recent)?.text.trim();
    if (!text) {
      this.showLocalStatus("Select some text first", 4000);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      this.showLocalStatus("Copied");
    } catch (error) {
      console.error("[Omni Book Reader] Could not copy the selection", error);
      this.showLocalStatus("Could not copy the selection", 4000);
    }
    this.clearPendingSelection();
  }

  /** Defines the selected English word, or translates other languages, and shows only the result. */
  /** "define" looks the word up (other languages are translated into English); "translate" asks for a language. */
  private async lookUpSelection(mode: "define" | "translate" = "define"): Promise<void> {
    // Android can clear the selection as the toolbar is tapped (dismissing its own Copy/Share bar),
    // so fall back to the selection made a moment ago.
    const recent = this.lastSelection && Date.now() - this.lastSelection.at < RECENT_SELECTION_MS ? this.lastSelection.pending : null;
    const pending = this.pendingSelection ?? recent;
    if (!pending?.text.trim()) {
      this.showLocalStatus("Select a word or phrase first", 4000);
      return;
    }
    if (this.lookupInFlight) {
      this.showLocalStatus("Still looking up the previous word…");
      return;
    }
    this.lookupInFlight = true;
    this.closeLookupPanel();
    if (!this.rootEl) {
      this.lookupInFlight = false;
      return;
    }
    // Showing the result ends the selection too, so closing the result is the only tap left.
    this.clearPendingSelection();
    // The panel shared with PDF Annotator, inside the reader so it stays visible in focus mode
    // (whose full-screen layer sits above Obsidian's modals).
    const panel = new LookupPanel(this.rootEl, {
      text: pending.text,
      onCopy: (text) => navigator.clipboard.writeText(text),
      onSave: (result) => this.saveLookup(pending, result, mode),
      onClose: () => {
        if (this.lookupPanel === panel) this.lookupPanel = null;
      },
    });
    this.lookupPanel = panel;
    if (mode === "translate") {
      panel.translate(pending.text);
      this.lookupInFlight = false;
      return;
    }
    try {
      const result = await lookUpSelection(pending.text);
      if (panel.isOpen) panel.showResult(result);
    } catch (error) {
      console.error("[Omni Book Reader] Word lookup failed", error);
      if (panel.isOpen) panel.showError(error);
    } finally {
      this.lookupInFlight = false;
    }
  }

  private closeLookupPanel(): void {
    this.lookupPanel?.remove();
    this.lookupPanel = null;
  }

  /** Highlights the looked-up text and keeps the result as its note, tagged #definition or #translation. */
  private async saveLookup(pending: PendingSelection, result: LookupResult, mode: "define" | "translate"): Promise<void> {
    this.pendingSelection ??= pending;
    if (this.pendingSelection.cfi !== pending.cfi) throw new Error("The selection changed; look the word up again to save it");
    const settings = this.plugin.getReaderSettings();
    // Words saved from Define are always blue, so they stand out; this does not change the last color used.
    const highlight = mode === "define"
      ? await this.commitHighlight(DEFINITION_COLOR, "highlight", false)
      : await this.commitHighlight(settings.defaultHighlightColor, "highlight");
    if (!highlight) throw new Error("Could not highlight the selection");
    highlight.lookup = true;
    const summary = lookupSummary(result);
    const note = highlight.note?.includes(summary) ? highlight.note : [highlight.note?.trim(), summary].filter(Boolean).join(" ");
    await this.saveHighlightEdit(highlight, {
      note,
      color: highlight.color,
      style: highlight.style,
      tags: Array.from(new Set([...highlight.tags, lookupTag(result)])),
    });
  }

  private openHighlightTags(highlight: ReaderHighlight): void {
    new HighlightTagsModal(this.app, highlight, async (tags) => {
      // Highlights saved this way are listed in the book note's Quotes property (kept by the background device).
      highlight.quote = true;
      await this.saveHighlightEdit(highlight, {
        note: highlight.note ?? "",
        color: highlight.color,
        style: highlight.style,
        tags,
      });
    }).open();
  }

  /** The colors offered for this book: the shared palette, then the colors it added. */
  private bookPalette(): HighlightColor[] {
    return paletteColors(this.bookState?.extraColors ?? []);
  }

  /** Colors for a picker: the book's palette plus `also` (colors in use that left it), named as this book names them. */
  private colorChoices(also: HighlightColor[] = []): ColorChoice[] {
    const names = this.bookState?.colorNames ?? {};
    return Array.from(new Set([...this.bookPalette(), ...also]))
      .sort((left, right) => compareColors(left, right, names))
      .map((value) => ({ value, label: colorName(value, names) }));
  }

  /** The selection toolbar's color buttons for the open book. */
  private renderSelectionColors(): void {
    const container = this.selectionColorsEl;
    if (!container) return;
    container.empty();
    for (const choice of this.colorChoices()) {
      const label = `${choice.label} highlight`;
      const button = container.createEl("button", {
        cls: "omni-book-reader-color-button",
        attr: { type: "button", "aria-label": label, title: label },
      });
      button.setCssProps({ "--highlight-color": choice.value });
      button.toggleClass("is-active", choice.value === this.plugin.getReaderSettings().defaultHighlightColor);
      button.addEventListener("click", () => void this.commitHighlight(choice.value, "highlight").then(() => this.renderSelectionColors()));
    }
  }

  /** The "Highlight colors" window (shared with PDF Annotator): name this book's colors and add, change or remove colors. */
  openHighlightColors(): void {
    const state = this.bookState;
    if (!state || !this.file) {
      new Notice("Open an EPUB first");
      return;
    }
    const used = new Set(state.highlights.map((highlight) => highlight.color.toLowerCase()));
    new HighlightColorsModal(this.app, {
      subject: this.bookTitle || this.file.basename,
      colors: this.colorChoices(Array.from(used)).map((choice) => choice.value),
      extras: state.extraColors ?? [],
      used,
      names: state.colorNames ?? {},
      onSave: async (names, extras, recolor) => {
        if (state !== this.bookState) return;
        state.colorNames = names;
        state.extraColors = extras;
        if (state.colorOrder) state.colorOrder = state.colorOrder.map((color) => recolor.get(color) ?? color);
        state.noteSettingsUpdatedAt = Date.now();
        for (const highlight of state.highlights) {
          const next = recolor.get(highlight.color.toLowerCase());
          if (!next) continue;
          highlight.color = next;
          markHighlightEdited(highlight);
          if (this.reader) {
            await this.reader.deleteAnnotation({ value: highlight.cfi });
            await this.reader.addAnnotation(annotationFor(highlight));
          }
        }
        this.plugin.store.markChanged(0);
        this.renderSelectionColors();
        this.renderHighlights();
        await this.syncAnnotationDocuments();
      },
    }).open();
  }

  private async saveHighlightEdit(highlight: ReaderHighlight, edit: HighlightEdit): Promise<void> {
    const note = edit.note.replace(/\r\n?/g, "\n").trim();
    if (note.length > 20000) throw new Error("A note cannot exceed 20,000 characters");
    const appearanceChanged = highlight.color !== edit.color || highlight.style !== edit.style;
    highlight.color = edit.color;
    highlight.style = edit.style;
    highlight.tags = edit.tags;
    markHighlightEdited(highlight);
    if (note) {
      highlight.note = note;
      highlight.noteUpdatedAt = Date.now();
    } else {
      delete highlight.note;
      delete highlight.noteUpdatedAt;
    }
    if (appearanceChanged && this.reader) {
      await this.reader.deleteAnnotation({ value: highlight.cfi });
      await this.reader.addAnnotation(annotationFor(highlight));
    }
    this.plugin.store.markChanged(0);
    await this.syncAnnotationDocuments();
    this.renderHighlights();
    this.showLocalStatus(note ? "Annotation and note saved" : "Annotation saved");
  }

  private async syncAnnotationDocuments(): Promise<boolean> {
    if (!this.file || !this.bookState) return false;
    try {
      if (!await this.plugin.syncAnnotationDocuments({
        sourceFile: this.file,
        state: this.bookState,
        title: this.bookTitle,
        author: this.bookAuthor,
      })) return false;
      this.plugin.store.markChanged(0);
      return true;
    } catch (error) {
      console.error("[Omni Book Reader] Could not sync annotation documents", error);
      new Notice(error instanceof Error
        ? `Could not sync highlight and note documents: ${error.message}`
        : "Could not sync highlight and note documents");
      return false;
    }
  }

  /**
   * After a touch selection settles, set the same range again from script so Android dismisses its
   * Copy/Share/Select all bar, which otherwise covers the reader's toolbar ("Hide Android's text menu").
   */
  private scheduleNativeMenuDismissal(document: Document): void {
    if (this.nativeMenuTimer !== null) window.clearTimeout(this.nativeMenuTimer);
    this.nativeMenuTimer = window.setTimeout(() => {
      this.nativeMenuTimer = null;
      const selection = document.defaultView?.getSelection?.() ?? document.getSelection?.();
      if (!selection || !shouldDismissNativeSelectionMenu({
        isAndroid: Platform.isAndroidApp,
        enabled: this.plugin.getReaderSettings().hideAndroidTextMenu,
        hasSelection: selection.rangeCount > 0 && !selection.isCollapsed,
        touchInProgress: this.selectionTouchGestureActive,
      })) return;
      try {
        const range = selection.getRangeAt(0).cloneRange();
        selection.removeAllRanges();
        selection.addRange(range);
      } catch {
        // The section may have been unloaded meanwhile.
      }
    }, NATIVE_MENU_DISMISS_DELAY_MS);
  }

  private clearPendingSelection(clearNative = true): void {
    if (this.selectionClearTimer !== null) window.clearTimeout(this.selectionClearTimer);
    this.selectionClearTimer = null;
    if (clearNative) {
      this.selectionPageTurnGuardUntil = 0;
      this.selectionNavigationNoticeShown = false;
      this.selectionTouchGestureActive = false;
    }
    if (clearNative) {
      try {
        this.pendingSelection?.selection.removeAllRanges();
        this.reader?.deselect();
      } catch {
        // The iframe may already have been unloaded.
      }
    }
    this.pendingSelection = null;
    this.selectionToolbarEl?.removeClass("is-visible");
    this.uiState.close("selection");
  }

  /** The page shown in the reader: the publisher's page label when the EPUB has one, otherwise the location number. */
  /**
   * The printed page at the current position, for the page button and `Progress`: the EPUB's printed
   * page label, else an estimate from `Duration`, else the reader's own page count.
   */
  private progressPage(): string {
    const location = this.currentLocation.location?.current;
    return printedPage({
      label: formatLanguageValue(this.currentLocation.pageItem?.label),
      fraction: this.currentLocation.fraction ?? 0,
      pageCount: this.pageCount,
      location: typeof location === "number" ? location : null,
    });
  }

  /** Reads `Duration` from the book note (the printed page count), and shows the page again. */
  private refreshPageCount(): void {
    const note = this.file ? this.plugin.findBookNote(this.file) : null;
    const frontmatter = note ? this.app.metadataCache.getFileCache(note)?.frontmatter : undefined;
    const count = parsePageCount(frontmatter?.[DURATION_PROPERTY]);
    if (count === this.pageCount) return;
    this.pageCount = count;
    if (this.currentLocation.cfi) this.showPage(this.currentLocation);
  }

  private currentPageLabel(): string {
    const label = formatLanguageValue(this.currentLocation.pageItem?.label);
    if (label) return label.slice(0, 50);
    const location = this.currentLocation.location?.current;
    return typeof location === "number" && location > 0 ? String(location) : "";
  }

  /** Shows the printed page (see `progressPage`) on the page button and in the location text. */
  private showPage(location: FoliateLocation): void {
    const page = this.progressPage();
    const loc = location.location?.current;
    const total = location.location?.total;
    const printed = Boolean(formatLanguageValue(location.pageItem?.label) || this.pageCount);
    const locationText = page && printed
      ? `Page ${page}${this.pageCount ? ` of ${this.pageCount}` : ""}`
      : loc && total ? `Page ${loc} / ${total}` : loc ? `Location ${loc}` : "";
    this.locationTextEl?.setText(locationText);
    this.pageButtonEl?.setText(page && printed
      ? `p. ${page}${this.pageCount ? ` / ${this.pageCount}` : ""}`
      : loc && total ? `${loc} / ${total}` : percentage(location.fraction ?? 0));
    this.immersiveLocationEl?.setText(locationText || "Locating");
  }

  private onRelocate(location: FoliateLocation): void {
    this.noteReadingActivity();
    this.currentLocation = location ?? {};
    const fraction = location.fraction ?? 0;
    if (this.progressEl) this.progressEl.value = String(fraction);
    this.progressTextEl?.setText(percentage(fraction));
    if (this.sidebarProgressEl) this.sidebarProgressEl.value = String(fraction);
    this.sidebarProgressTextEl?.setText(percentage(fraction));
    const chapter = this.currentChapter();
    this.chapterEl?.setText(chapter);
    this.showPage(location);
    this.updateCurrentToc(location.tocItem?.href);
    this.updateBookmarkButton();
    this.revealChrome();

    if (this.bookState?.readingStats) {
      this.bookState.readingStats.furthestFraction = Math.max(this.bookState.readingStats.furthestFraction, fraction);
      if (fraction >= 0.98 && !this.bookState.readingStats.completedAt) setCompletion(this.bookState.readingStats, Date.now());
      this.updateReadingStatsText();
    }

    if (!this.bookState || !location.cfi) return;
    if (this.progressTimer !== null) window.clearTimeout(this.progressTimer);
    this.progressTimer = window.setTimeout(() => {
      this.progressTimer = null;
      this.saveCurrentPosition();
    }, POSITION_SAVE_DELAY_MS);
  }

  /**
   * Writes the page read on this device into the book note's `Progress`, on whichever device the
   * reading happens. Only after reading moved the position here, and only when the value changes.
   */
  writeProgress(): void {
    if (this.progressTimer !== null) {
      window.clearTimeout(this.progressTimer);
      this.progressTimer = null;
      this.saveCurrentPosition();
    }
    const pending = this.progressUnwritten;
    if (!pending) return;
    this.progressUnwritten = null;
    void this.plugin.recordReadingProgress(pending.file, pending.page).catch((error: unknown) => {
      console.error("[Omni Book Reader] Could not record reading progress in the book note", error);
    });
  }

  private saveCurrentPosition(): void {
    if (!this.bookState || !this.currentLocation.cfi) return;
    const synced = this.syncedPosition && Date.now() <= this.syncedPosition.until ? this.syncedPosition.position : null;
    this.syncedPosition = null;
    const page = this.progressPage();
    const stored = this.bookState.position;
    // Only reading moves the position forward in time. Opening the book, a re-layout or following another
    // device leaves the saved position (and its time) alone, so it never overrides newer reading elsewhere.
    if (!this.readMovedSinceSave && !synced && stored) return;
    const readHere = this.readMovedSinceSave;
    this.readMovedSinceSave = false;
    this.bookState.position = {
      cfi: this.currentLocation.cfi,
      fraction: this.currentLocation.fraction ?? 0,
      updatedAt: synced?.updatedAt ?? Date.now(),
      ...(synced?.page ? { page: synced.page } : page ? { page } : {}),
    };
    const savedPage = this.bookState.position.page;
    if (readHere && this.file && savedPage) this.progressUnwritten = { file: this.file, page: savedPage };
    this.plugin.store.markChanged(0, "progress");
  }

  private currentChapter(): string {
    return formatLanguageValue(this.currentLocation.tocItem?.label) || "Untitled chapter";
  }

  private startReadingStats(): void {
    if (!this.bookState) return;
    const now = Date.now();
    this.bookState.readingStats ??= {
      totalReadingMs: 0,
      lastOpenedAt: now,
      lastReadAt: now,
      furthestFraction: this.bookState.position?.fraction ?? 0,
    };
    this.bookState.readingStats.lastOpenedAt = now;
    this.statsLastTick = now;
    this.statsLastActivity = now;
    this.sessionReadingMs = 0;
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer);
    this.statsTimer = window.setInterval(() => this.tickReadingStats(), 15000);
    if (this.progressWriteTimer !== null) window.clearInterval(this.progressWriteTimer);
    this.progressWriteTimer = window.setInterval(() => this.writeProgress(), PROGRESS_WRITE_INTERVAL_MS);
    this.plugin.store.markChanged(0, "progress");
    this.updateReadingStatsText();
  }

  private noteReadingActivity(): void {
    this.tickReadingStats();
    this.statsLastActivity = Date.now();
  }

  private tickReadingStats(): void {
    const now = Date.now();
    if (!this.bookState?.readingStats || !this.statsLastTick) return;
    const elapsed = Math.max(0, Math.min(30000, now - this.statsLastTick));
    this.statsLastTick = now;
    if (document.visibilityState === "hidden" || now - this.statsLastActivity > 120000) return;
    this.bookState.readingStats.totalReadingMs += elapsed;
    addDeviceReadingTime(this.bookState.readingStats, elapsed);
    this.bookState.readingStats.lastReadAt = now;
    this.sessionReadingMs += elapsed;
    this.plugin.store.markChanged(250, "progress");
    this.updateReadingStatsText();
  }

  private updateReadingStatsText(): void {
    const remaining = this.bookState?.readingStats;
    const estimate = remaining && remaining.furthestFraction >= 0.02
      ? remaining.totalReadingMs / remaining.furthestFraction * (1 - remaining.furthestFraction)
      : 0;
    this.readingStatsEl?.setText(`This session ${duration(this.sessionReadingMs)}${estimate ? ` · about ${duration(estimate)} left` : ""}`);
  }

  openReadingStats(): void {
    this.tickReadingStats();
    const stats = this.bookState?.readingStats;
    if (!stats) {
      new Notice("No reading statistics yet");
      return;
    }
    new ReadingStatsModal(this.app, stats, this.sessionReadingMs, () => {
      setCompletion(stats, stats.completedAt ? undefined : Date.now());
      this.plugin.store.markChanged(0);
    }).open();
  }

  private renderToc(items: FoliateTocItem[]): void {
    if (!this.tocPanelEl) return;
    this.tocPanelEl.empty();
    this.tocLinks.clear();
    const countItems = (entries: FoliateTocItem[]): number => entries.reduce((total, item) => total + 1 + countItems(item.subitems ?? []), 0);
    this.tabCountEls.get("toc")?.setText(String(countItems(items)));
    if (!items.length) {
      this.tocPanelEl.createDiv({ cls: "omni-book-reader-empty", text: "This book has no table of contents" });
      return;
    }
    this.renderTocLevel(this.tocPanelEl, items, 0);
  }

  private renderTocLevel(parent: HTMLElement, items: FoliateTocItem[], depth: number): void {
    const list = parent.createEl("ul", { cls: "omni-book-reader-toc-list" });
    for (const item of items) {
      const row = list.createEl("li");
      const label = formatLanguageValue(item.label) || "Untitled chapter";
      const button = row.createEl("button", { cls: "omni-book-reader-list-button", attr: { type: "button", "data-depth": String(depth) } });
      button.style.setProperty("--omni-book-reader-toc-indent", `${Math.min(depth, 4) * 12}px`);
      button.createSpan({ cls: "omni-book-reader-toc-dot", attr: { "aria-hidden": "true" } });
      button.createSpan({ cls: "omni-book-reader-toc-label", text: label });
      const marker = button.createSpan({ cls: "omni-book-reader-toc-current-marker", text: "Current" });
      marker.setAttribute("aria-hidden", "true");
      if (item.href) {
        this.tocLinks.set(item.href, button);
        button.addEventListener("click", () => {
          void this.reader?.goTo(item.href as string);
          if (Platform.isMobile) this.setSidebarOpen(false);
        });
      } else {
        button.disabled = true;
      }
      if (item.subitems?.length) {
        row.addClass("has-children");
        this.renderTocLevel(row, item.subitems, depth + 1);
      }
    }
  }

  private updateCurrentToc(href: string | undefined): void {
    for (const button of this.tocLinks.values()) {
      button.removeClass("is-current");
      button.closest("li")?.classList.remove("has-current-child");
    }
    const current = href ? this.tocLinks.get(href) : undefined;
    current?.addClass("is-current");
    let ancestor = current?.closest("li")?.parentElement?.closest("li");
    while (ancestor) {
      ancestor.classList.add("has-current-child");
      ancestor = ancestor.parentElement?.closest("li") ?? null;
    }
  }

  private renderBookmarks(): void {
    if (!this.bookmarkPanelEl) return;
    this.bookmarkPanelEl.empty();
    const items = this.bookState?.bookmarks ?? [];
    this.tabCountEls.get("bookmarks")?.setText(String(items.length));
    if (!items.length) {
      this.bookmarkPanelEl.createDiv({ cls: "omni-book-reader-empty", text: "No bookmarks yet" });
      return;
    }
    for (const bookmark of items) this.renderBookmarkItem(this.bookmarkPanelEl, bookmark);
  }

  private renderBookmarkItem(parent: HTMLElement, bookmark: Bookmark): void {
    const row = parent.createDiv({ cls: `omni-book-reader-saved-item${bookmark.stale ? " is-stale" : ""}` });
    const open = row.createEl("button", { cls: "omni-book-reader-saved-content", attr: { type: "button" } });
    open.createDiv({ cls: "omni-book-reader-saved-title", text: bookmark.chapter });
    open.createDiv({ cls: "omni-book-reader-saved-meta", text: `${percentage(bookmark.fraction)} · ${new Date(bookmark.createdAt).toLocaleDateString("en-US")}` });
    open.addEventListener("click", () => void this.navigateSavedLocation(bookmark));
    const remove = iconButton(row, "trash-2", "Delete bookmark");
    remove.addEventListener("click", () => {
      if (!this.bookState) return;
      this.bookState.bookmarks = this.bookState.bookmarks.filter((item) => item.id !== bookmark.id);
      recordBookmarkDeletion(this.bookState, bookmark.id);
      this.plugin.store.markChanged(0);
      this.renderBookmarks();
      this.updateBookmarkButton();
    });
  }

  private renderHighlights(): void {
    const panel = this.highlightPanelEl;
    if (!panel) return;
    if (!this.highlightFilterBar || !panel.contains(this.highlightFilterBar.el)) {
      panel.empty();
      this.highlightFilterBar = new FilterBar(panel, {
        searchPlaceholder: "Search highlights",
        onChange: (filters) => {
          this.highlightFilters = filters;
          this.renderHighlights();
        },
        onEditColors: () => this.openHighlightColors(),
      });
      this.highlightListEl = panel.createDiv({ cls: "omni-book-reader-highlight-list" });
    }
    const items = this.bookState?.highlights ?? [];
    this.tabCountEls.get("highlights")?.setText(String(items.length));

    const names = this.bookState?.colorNames ?? {};
    const inOrder = [...items].sort(comparePosition);
    const counts = new Map<string, number>();
    const tags = new Set<string>();
    for (const highlight of items) {
      counts.set(highlight.color, (counts.get(highlight.color) ?? 0) + 1);
      for (const tag of highlight.tags) tags.add(tag);
    }
    const chapters = Array.from(new Set(inOrder.map((highlight) => highlight.chapter)));
    const colors = this.colorChoices(Array.from(counts.keys()));
    // Drop filters whose color, tag or chapter no longer has highlights.
    const filters = this.highlightFilters;
    if (filters.color && !colors.some((choice) => choice.value === filters.color)) filters.color = "";
    if (filters.tag && !tags.has(filters.tag)) filters.tag = "";
    if (filters.section && !chapters.includes(filters.section)) filters.section = "";
    const query = filters.query.trim().toLowerCase();
    const filtered = inOrder.filter((highlight) => {
      if (filters.color && highlight.color !== filters.color) return false;
      if (filters.tag && !highlight.tags.includes(filters.tag)) return false;
      if (filters.section && highlight.chapter !== filters.section) return false;
      if (filters.note === "with-note" && !highlight.note?.trim()) return false;
      if (filters.note === "without-note" && highlight.note?.trim()) return false;
      if (!matchesDate(highlight.createdAt, filters.date)) return false;
      if (!query) return true;
      return [highlight.text, highlight.note ?? "", highlight.chapter, ...highlight.tags].join("\u0000").toLowerCase().includes(query);
    });
    if (filters.sort === "newest") filtered.sort((left, right) => right.createdAt - left.createdAt);
    else if (filters.sort === "oldest") filtered.sort((left, right) => left.createdAt - right.createdAt);
    else if (filters.sort === "color") filtered.sort((left, right) => compareColors(left.color, right.color, names) || comparePosition(left, right));
    this.highlightFilterBar.update({
      filters,
      colors: colors.map((choice) => ({ value: choice.value, label: choice.label, count: counts.get(choice.value) ?? 0, named: hasCustomColorName(choice.value, names) })),
      tags: Array.from(tags).sort((left, right) => left.localeCompare(right, "en-US")),
      sections: chapters,
      sectionWord: "chapters",
      pageNotes: false,
      shown: filtered.length,
      total: items.length,
    });

    const list = this.highlightListEl;
    if (!list) return;
    list.empty();
    if (!items.length) {
      list.createDiv({ cls: "omni-book-reader-empty", text: "Select text to create a highlight" });
      return;
    }
    if (!filtered.length) {
      list.createDiv({ cls: "omni-book-reader-empty", text: "No annotations match these filters" });
      return;
    }
    // Cards look like PDF Annotator's: color strip, a meta line (page, kind, tags, color name, edit),
    // the passage, then the note under a rule.
    for (const highlight of filtered) {
      const card = list.createDiv({ cls: `omni-book-reader-card${highlight.stale ? " is-stale" : ""}`, attr: { role: "button", tabindex: "0" } });
      card.setCssProps({ "--mark-color": highlight.color });
      card.setAttr("aria-label", `Go to highlight${highlight.page ? ` on page ${highlight.page}` : ""}`);
      const meta = card.createDiv({ cls: "omni-book-reader-card-meta" });
      meta.createEl("strong", { text: highlight.page ? `p. ${highlight.page}` : "—" });
      if (highlight.chapter && highlight.chapter !== "Untitled chapter") meta.createSpan({ cls: "omni-book-reader-card-chapter", text: highlight.chapter });
      meta.createSpan({ text: highlight.lookup ? (highlight.tags.includes("translation") ? "translation" : "definition") : highlight.note ? "note" : "highlight" });
      if (highlight.tags.length) meta.createSpan({ cls: "omni-book-reader-card-tags", text: highlight.tags.map((tag) => `#${tag}`).join(" ") });
      meta.createSpan({ cls: "omni-book-reader-card-color", text: colorName(highlight.color, names) });
      const edit = iconButton(meta, "pencil", highlight.note ? "Edit annotation and note" : "Edit annotation and add note");
      edit.addClass("omni-book-reader-card-edit");
      edit.addEventListener("click", (event) => {
        event.stopPropagation();
        this.openHighlightActions(highlight);
      });
      const text = card.createDiv({ cls: "omni-book-reader-card-text", text: highlight.text });
      if (highlight.note?.trim()) {
        text.addClass("has-note");
        card.createDiv({ cls: "omni-book-reader-card-note", text: highlight.note });
      }
      card.addEventListener("click", () => void this.navigateSavedLocation(highlight));
      card.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        void this.navigateSavedLocation(highlight);
      });
    }
  }

  private openAnnotationDocument(path: string): void {
    void this.app.workspace.openLinkText(path, this.file?.path ?? "", false);
  }

  private async navigateSavedLocation(item: Bookmark | ReaderHighlight): Promise<void> {
    if (!this.reader) return;
    if (!canNavigateToSavedLocation(item.cfi, (target) => this.reader?.resolveNavigation(target))) {
      item.stale = true;
      this.plugin.store.markChanged(0, "progress");
      this.renderBookmarks();
      this.renderHighlights();
      new Notice("This location is no longer valid. Its data was kept for review or deletion.");
      return;
    }
    try {
      await this.reader.goTo(item.cfi);
    } catch {
      item.stale = true;
      this.plugin.store.markChanged(0, "progress");
      this.renderBookmarks();
      this.renderHighlights();
      new Notice("This location is no longer valid. Its data was kept for review or deletion.");
      return;
    }
    item.stale = false;
    if (Platform.isMobile) this.setSidebarOpen(false);
  }

  private updateBookmarkButton(): void {
    const active = Boolean(this.currentLocation.cfi && this.bookState?.bookmarks.some((item) => item.cfi === this.currentLocation.cfi));
    this.bookmarkButton?.toggleClass("is-active", active);
    this.bookmarkButton?.setAttribute("aria-label", active ? "Remove bookmark here" : "Add bookmark here");
  }

  private scheduleSearch(): void {
    if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
    this.searchSession.cancel();
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = null;
      void this.performSearch(this.searchInputEl?.value.trim() ?? "");
    }, 250);
  }

  private async performSearch(query: string): Promise<void> {
    if (!this.reader || !this.searchResultsEl || !this.searchStatusEl) return;
    const token = this.searchSession.begin();
    this.searchResultsEl.empty();
    this.reader.clearSearch();
    if (!query) {
      this.searchStatusEl.setText("Enter a keyword to search");
      return;
    }
    this.searchStatusEl.setText("Searching 0%…");
    let count = 0;
    let truncated = false;
    try {
      for await (const result of this.reader.search({
        query,
        matchCase: false,
        matchDiacritics: false,
        matchWholeWords: false,
      })) {
        if (!this.searchSession.isActive(token)) break;
        if (result === "done") break;
        if ("progress" in result) {
          this.searchStatusEl.setText(`Searching ${percentage(result.progress)}… ${count} found`);
          continue;
        }
        const group = result;
        for (const item of group.subitems) {
          if (count >= 500) {
            truncated = true;
            break;
          }
          this.renderSearchResult(group.label || "Untitled chapter", item);
          count += 1;
        }
        if (truncated) break;
      }
      if (this.searchSession.isActive(token)) {
        this.searchStatusEl.setText(truncated
          ? "Showing the first 500 results. Narrow your search."
          : `${count} results found`);
      }
    } catch (error) {
      if (this.searchSession.isActive(token)) {
        console.error("[Omni Book Reader] Search failed", error);
        this.searchStatusEl.setText("Search failed. Try again.");
      }
    }
  }

  private renderSearchResult(label: string, item: FoliateSearchItem): void {
    if (!this.searchResultsEl) return;
    const button = this.searchResultsEl.createEl("button", { cls: "omni-book-reader-search-result", attr: { type: "button" } });
    button.createDiv({ cls: "omni-book-reader-search-result-title", text: label });
    button.createDiv({ cls: "omni-book-reader-search-result-excerpt", text: excerptToText(item.excerpt) || "Matching text" });
    button.addEventListener("click", () => {
      void this.reader?.select(item.cfi);
      if (Platform.isMobile) this.setSidebarOpen(false);
    });
  }

  private activateTab(tab: SidebarTab): void {
    this.activeTab = tab;
    if (tab !== "search" && this.plugin.getReaderSettings().lastSidebarTab !== tab) {
      this.plugin.updateReaderSettings({ lastSidebarTab: tab });
    }
    for (const [key, button] of this.tabButtons) {
      const active = key === tab;
      button.toggleClass("is-active", active);
      button.setAttribute("aria-selected", String(active));
    }
    for (const [key, panel] of this.tabPanels) panel.toggleClass("is-active", key === tab);
    // Export belongs to the annotations, so it shows on that tab only.
    this.sidebarExportButton?.toggleClass("is-hidden", tab !== "highlights");
  }

  private setSidebarOpen(open: boolean): void {
    this.sidebarOpen = open;
    this.rootEl?.toggleClass("is-sidebar-open", open);
    this.sidebarEl?.setAttribute("aria-hidden", String(!open));
    this.sidebarBackdropEl?.toggleClass("is-visible", open);
  }

  private handleKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    if (isEditableTarget(event.target)) return;
    if (event.key === "Escape") {
      if (this.lookupPanel?.isOpen) this.closeLookupPanel();
      else if (this.pageJumpEl?.hasClass("is-open")) this.closePageJump();
      else if (this.quickSettingsOpen) this.toggleQuickSettings(false);
      else if (this.pendingSelection) this.clearPendingSelection();
      else if (this.focusMode) void this.toggleFocusMode(false);
      else if (Platform.isMobile && this.sidebarOpen) this.setSidebarOpen(false);
      return;
    }
    if (!this.reader || event.metaKey || event.ctrlKey || event.altKey) return;
    const pageTurnKey = event.key === "ArrowLeft" || event.key === "ArrowUp"
      || event.key === "ArrowRight" || event.key === "ArrowDown"
      || event.key === "PageUp" || event.key === "Home"
      || event.key === "PageDown" || event.key === " " || event.key === "End";
    if (!pageTurnKey || this.blockPageTurnForSelection("ordinary", undefined, event)) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      this.queuePageTurn("previous");
    } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      this.queuePageTurn("next");
    } else if (event.key === "PageUp" || event.key === "Home") {
      event.preventDefault();
      if (event.key === "Home") void this.reader.goToFraction(0);
      else this.queuePageTurn("previous");
    } else if (event.key === "PageDown" || event.key === " " || event.key === "End") {
      event.preventDefault();
      if (event.key === "End") void this.reader.goToFraction(1);
      else this.queuePageTurn("next");
    }
  }

  private handleWheel(event: WheelEvent): void {
    if (!this.reader || this.plugin.getReaderSettings().layout !== "paginated") return;
    if (event.ctrlKey || event.metaKey || isEditableTarget(event.target)) return;
    const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    if (!delta) return;
    if (this.blockPageTurnForSelection("ordinary", undefined, event)) return;
    event.preventDefault();
    this.noteReadingActivity();
    const normalized = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? delta * 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? delta * 100
        : delta;
    this.wheelDelta += normalized;
    if (Math.abs(this.wheelDelta) < 70) return;
    const now = Date.now();
    if (now - this.lastWheelTurnAt < 260) return;
    const forward = this.wheelDelta > 0;
    this.wheelDelta = 0;
    this.lastWheelTurnAt = now;
    this.queuePageTurn(forward ? "next" : "previous");
  }

  private handleMobileHardwareKey(event: KeyboardEvent): void {
    if (!Platform.isMobile || !this.reader || event.repeat || isEditableTarget(event.target)) return;
    if (!this.focusMode && this.app.workspace.getActiveViewOfType(OmniBookReaderView) !== this) return;
    const direction = mobilePageTurnDirection(event);
    if (!direction) return;
    if (this.blockPageTurnForSelection("ordinary", undefined, event)) return;
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    this.noteReadingActivity();
    this.queuePageTurn(direction);
  }

  private showLoading(message: string, progress = 0, detail = ""): void {
    if (!this.viewerEl) return;
    if (!this.loadingEl?.isConnected || !this.loadingEl.querySelector(".omni-book-reader-loading-title")) {
      this.loadingEl?.remove();
      this.loadingEl = this.viewerEl.createDiv({
        cls: "omni-book-reader-loading",
        attr: { role: "status", "aria-live": "polite", "aria-busy": "true" },
      });
      this.loadingEl.createDiv({ cls: "omni-book-reader-loading-mark", attr: { "aria-hidden": "true" } });
      this.loadingEl.createDiv({ cls: "omni-book-reader-loading-title" });
      const track = this.loadingEl.createDiv({
        cls: "omni-book-reader-loading-track",
        attr: { role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" },
      });
      track.createDiv({ cls: "omni-book-reader-loading-bar" });
      this.loadingEl.createDiv({ cls: "omni-book-reader-loading-detail" });
    }
    const value = Math.max(0, Math.min(1, progress));
    this.loadingEl.querySelector<HTMLElement>(".omni-book-reader-loading-title")?.setText(message);
    this.loadingEl.querySelector<HTMLElement>(".omni-book-reader-loading-detail")?.setText(detail);
    const track = this.loadingEl.querySelector<HTMLElement>(".omni-book-reader-loading-track");
    track?.setAttribute("aria-valuenow", String(Math.round(value * 100)));
    this.loadingEl.querySelector<HTMLElement>(".omni-book-reader-loading-bar")
      ?.style.setProperty("--omni-book-reader-load-progress", `${value * 100}%`);
  }

  private hideLoading(): void {
    this.loadingEl?.remove();
    this.loadingEl = null;
  }

  private showLoadError(file: TFile, error: unknown): void {
    if (!this.viewerEl) return;
    this.viewerEl.empty();
    const panel = this.viewerEl.createDiv({ cls: "omni-book-reader-error" });
    panel.createEl("h3", { text: "Could not open this EPUB" });
    panel.createEl("p", { text: error instanceof Error ? error.message : "The file may be damaged or use an unsupported format." });
    const retry = panel.createEl("button", { cls: "mod-cta", text: "Retry" });
    retry.addEventListener("click", () => void this.loadBook(file));
  }

  private async cleanupReader(invalidateLoad = true): Promise<void> {
    if (this.chromeTimer !== null) window.clearTimeout(this.chromeTimer);
    this.chromeTimer = null;
    if (this.localStatusTimer !== null) window.clearTimeout(this.localStatusTimer);
    this.localStatusTimer = null;
    this.selectionPageTurnGuardUntil = 0;
    this.closeLookupPanel();
    this.lastSelection = null;
    clearInlinedResourceCache();
    if (this.nativeMenuTimer !== null) window.clearTimeout(this.nativeMenuTimer);
    this.nativeMenuTimer = null;
    if (invalidateLoad) this.loadGeneration += 1;
    this.saveCurrentPosition();
    this.writeProgress();
    if (this.progressWriteTimer !== null) window.clearInterval(this.progressWriteTimer);
    this.progressWriteTimer = null;
    this.tickReadingStats();
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer);
    this.statsTimer = null;
    this.statsLastTick = 0;
    this.statsLastActivity = 0;
    this.searchSession.cancel();
    if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
    if (this.progressTimer !== null) window.clearTimeout(this.progressTimer);
    this.searchTimer = null;
    this.progressTimer = null;
    this.clearPendingSelection(false);
    if (this.sidebarCoverUrl) URL.revokeObjectURL(this.sidebarCoverUrl);
    this.sidebarCoverUrl = null;
    this.sidebarCoverEl?.removeClass("has-image");
    this.sidebarCoverEl?.querySelector("img")?.remove();
    await this.toggleFocusMode(false);
    for (const cleanup of this.cleanupCallbacks.splice(0)) {
      try { cleanup(); } catch { /* Ignore cleanup races. */ }
    }
    this.attachedDocuments = new WeakSet<Document>();
    const reader = this.reader;
    this.reader = null;
    this.pageTurnRunId += 1;
    this.pageTurnRunning = false;
    this.pendingPageTurn = null;
    if (reader) {
      try { reader.clearSearch(); } catch { /* Reader may not have opened fully. */ }
      try { reader.close(); } catch { /* Reader may not have opened fully. */ }
      try { reader.book?.sections?.forEach((section) => section.unload?.()); } catch { /* Best effort. */ }
      try { reader.book?.destroy?.(); } catch { /* Best effort. */ }
      reader.remove();
    }
    this.bookState = null;
    this.currentLocation = {};
    this.highlightFilters = { ...DEFAULT_FILTERS };
    this.fixedLayout = false;
    this.bookAuthor = "";
    this.loadedFileKey = "";
  }
}
