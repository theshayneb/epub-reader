import { describe, expect, it } from "vitest";
import { isReadingMove, parsePageCount, printedPage } from "../src/reading-position";
describe("which reader moves count as reading", () => {
  it("counts page turns, scrolling and links, but not re-layouts or restoring the saved place", () => {
    expect(isReadingMove("page", false)).toBe(true);
    expect(isReadingMove("snap", true)).toBe(true);
    expect(isReadingMove("scroll", false)).toBe(true);
    expect(isReadingMove("navigation", false)).toBe(true);
    expect(isReadingMove("navigation", true)).toBe(false);
    expect(isReadingMove("anchor", false)).toBe(false);
    expect(isReadingMove("selection", false)).toBe(false);
    expect(isReadingMove(undefined, false)).toBe(false);
  });
});

describe("printed pages for Progress and the page button", () => {
  it("reads the page count from Duration", () => {
    expect(parsePageCount(512)).toBe(512);
    expect(parsePageCount("512")).toBe(512);
    expect(parsePageCount(" 1,024 pages")).toBe(1024);
    expect(parsePageCount("")).toBeNull();
    expect(parsePageCount("unknown")).toBeNull();
    expect(parsePageCount(0)).toBeNull();
    expect(parsePageCount(undefined)).toBeNull();
  });

  it("prefers the printed label, then an estimate from Duration, then the reader's own count", () => {
    expect(printedPage({ label: "256", fraction: 0.62, pageCount: 512, location: 400 })).toBe("256");
    expect(printedPage({ label: "", fraction: 0.62, pageCount: 512, location: 400 })).toBe("317");
    expect(printedPage({ label: "", fraction: 0, pageCount: 512, location: 1 })).toBe("1");
    expect(printedPage({ label: "", fraction: 1, pageCount: 512, location: 650 })).toBe("512");
    expect(printedPage({ label: "", fraction: 0.62, pageCount: null, location: 400 })).toBe("400");
    expect(printedPage({ label: "", fraction: 0.62, pageCount: null, location: null })).toBe("");
  });
});
