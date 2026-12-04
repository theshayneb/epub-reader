/**
 * Whether a Foliate renderer relocation is the person reading on: turning a page ("page", "snap"),
 * scrolling ("scroll") or following a link, contents entry or search result ("navigation"). "anchor"
 * (re-layout after a resize or settings change) and "selection" are not.
 */
export function isReadingMove(reason: string | undefined, passive: boolean): boolean {
  if (reason === "page" || reason === "snap" || reason === "scroll") return true;
  return reason === "navigation" && !passive;
}

/** Book note property that holds the book's printed page count. */
export const DURATION_PROPERTY = "Duration";

/** A page count from the book note's `Duration` property: `512`, `"512"`, `"512 pages"`. Null otherwise. */
export function parsePageCount(value: unknown): number | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  const match = /^\s*(\d[\d,]*)/.exec(text);
  const count = match ? Number(match[1]!.replace(/,/g, "")) : NaN;
  return Number.isFinite(count) && count > 0 ? Math.round(count) : null;
}

export interface PrintedPageInput {
  /** The printed page label at this point, when the EPUB carries the paper edition's page numbers. */
  label: string;
  /** How far through the book (0–1). */
  fraction: number;
  /** The printed page count from the book note's `Duration`, when known. */
  pageCount: number | null;
  /** The reader's own page count (Foliate location) at this point, the last resort. */
  location: number | null;
}

/**
 * The page to show and record in `Progress`, in printed pages so `Progress ÷ Duration` is the share
 * read: the EPUB's printed page label when it has one; otherwise an estimate from how far through the
 * book this is times `Duration`; otherwise the reader's own page count. Empty when none is known.
 */
export function printedPage({ label, fraction, pageCount, location }: PrintedPageInput): string {
  if (label) return label.slice(0, 50);
  if (pageCount && Number.isFinite(fraction)) {
    return String(Math.min(pageCount, Math.max(1, Math.round(Math.min(1, Math.max(0, fraction)) * pageCount))));
  }
  return location && location > 0 ? String(location) : "";
}
