# ePub Reader

ePub Reader is a personal fork of Omni Book Reader. It installs as a separate plugin (id `omni-book-reader-mod`) with its own settings, sync folder, views and `obsidian://omni-book-reader-mod` links, so the original plugin's updates never replace it. On first run it imports reading progress, highlights, notes, bookmarks and reader settings once from the original plugin's folder if that is present. Disable the original plugin: only one plugin can open `.epub` files.

An all-in-one, local-first EPUB 2/3 reading workbench for Obsidian. It supports paginated and scrolled reading, nested tables of contents, full-book search, reading-position restore, bookmarks, color highlights, and notes attached to highlights.

The default reading typography follows Obsidian's configured text font and font size, then applies a comfortable long-form reading rhythm: 1.7 line height, 0.01em letter spacing, 0.65em paragraph spacing, a 720px text measure, and 48px page margins. Publisher, serif, and sans-serif font modes remain available. The typography panel also includes a one-click comfortable-default reset.

The plugin interface uses a plain, functional style built on Obsidian's own theme variables, so it follows your active light or dark theme, interface font, and accent color. Reduced-motion behavior, keyboard focus rings, and a mobile drawer layout are included. The plugin does not download web fonts or other interface assets.

Selecting text shows the same toolbar as PDF Annotator, in the same order: **colors** (tap one to highlight in it straight away), then **tag** and **note** (highlight in the color you used last, then ask for tags or open the note), **copy**, **define**, **translate** (choose the language in the result; it is remembered), and **close** (red). On phones and tablets the colors are one row and the actions a second, with close on the right. The color you used last is ringed.

Click a highlight in the book, or use its note button in the reader sidebar, to add or edit a note. The selection toolbar's tag button highlights the selection and asks for tags straight away; highlights saved this way are also added to the book note's `Quotes` list property as double-quoted entries such as `"The passage #quote #funny"` (double quotes inside the passage become single quotes). Highlights and notes are written into the book's own note, the Markdown file named exactly like the EPUB (`Dune - Frank Herbert.epub` → `Dune - Frank Herbert.md`), in one of two **note layouts**, the same two PDF Annotator offers. The first time a book's highlights are written, a window asks which one that book uses; switch any time with **Change note layout for this book**. Books whose note already lists highlights keep the quotes callout without asking.

- **Quotes callout**: directly under the line `> > > [!quotenew] Quotes & References` (added at the end of the note if it is missing), one line per highlight in book order: `> > - passage #quote #tags *-- your note* *(Chapter, [p. 14](link back into the book))*`. The plugin only adds, updates and removes its own lines (the ones with a link back into the book); anything else you write under the callout is left alone.
- **Headings by color**: a heading for each highlight color, shown in that color and in an order you choose (asked again on each export from the sidebar or command palette), with `- passage #tags *(Chapter, [pg. 14](link))*` under it and your note on its own line as `	- ["] *note*`. This sits between `%% ePub Reader highlights: start %%` and `%% ePub Reader highlights: end … %%` (hidden in reading view); only the lines between them are rewritten, so the rest of the note is yours. Use the sidebar export button or the command palette to refresh and open the note. The device you read on saves the page you reached in the book note's `Progress` property, in printed pages, so `Progress` divided by the note's `Duration` (the printed page count) is the share you have read. It is the EPUB's printed page number when the book has the paper edition's page numbers, otherwise an estimate from how far through the book you are times `Duration`, otherwise the reader's own page count. The page button shows the same page ("p. 256 / 512"), and "Go to" takes printed pages when `Duration` is set. It is written: every 3 minutes while you read, when you close the reading tab or open a different book in it, and when you leave the app. It writes only after you have actually read there (turned pages, scrolled, followed a link) and only when the page changed. Books with a generated `Notes.md` file from 1.1.1–1.1.10 (or an older Highlight/Note pair) are moved the next time they are opened: anything you wrote in those files is added to the book note, and the files go to the Obsidian trash.

Highlights have a color, a note and tags. (Older versions also offered underline, strikethrough and squiggly styles; highlights made that way keep their look, and their edit window has a button to turn them into a plain highlight.) The reader sidebar (contents, search, bookmarks and highlights) opens on the right and, on desktop, floats over the page like PDF Annotator's Annotations panel. Highlights are listed as cards in the same style as PDF Annotator's: page, chapter, tags and color name, the passage, and your note; tap a card to go to it, or its pencil to edit it. The highlights list has the same filter bar as PDF Annotator: search, color chips with counts and your color names, tag, chapter, with or without notes, date, and sort (reading order, newest, oldest or by color).

**Highlight colors** are the same as PDF Annotator's: yellow, green, blue, purple and pink. Use **Highlight colors** at the top of the sidebar's highlights list (or **Name highlight colors for this book**) to give a color a name for that book only, such as green → "Costs", and to add up to 12 more colors from presets or any hex value. Names show on the selection toolbar, in filters and as headings in the by-color note layout; a color named "important" comes first. Changing an added color recolors its highlights. Names, added colors, the heading order and the note layout sync between your devices with the rest of the book's data. Highlights from before 1.1.29 move to the new palette's shades automatically. **Update ePub Reader on every device before reading on it**: an older version reads the new colors as yellow and can sync that back. Exported entries include an Obsidian CFI link that reopens the source EPUB at the exact location.

On mobile, dragging text-selection handles keeps the current page in place, including vertical drags. For a passage spanning pages, highlight each page separately; page turns resume after saving or cancelling the selection.

Additional reading tools:

- Footnote and endnote links open an in-reader preview with an optional jump to the referenced position.
- The current chapter can be exported to managed-block Markdown, including its images and annotations. Images are stored in the chapter export `assets` folder.
- Clicking a book image opens a zoom viewer with copy-to-clipboard and save-to-Vault actions.
- Reading statistics track the current session, total active reading time, estimated remaining time, furthest progress, and completion state. Tracking pauses after two minutes without activity.
- Recent Reading is available from the ribbon and command palette for quickly continuing a book without a full bookshelf.
- Focus Paragraph mode dims surrounding text and supports previous/next paragraph navigation with buttons or Arrow Up/Down. Escape exits the mode.

## Defining and translating words

Select a word or phrase and tap the **Define or translate** button in the selection toolbar. English is looked up in a dictionary and shows its pronunciation, parts of speech and definitions; any other language is translated into English. The result appears in a panel at the top centre of the reader (the same panel PDF Annotator uses), so it never covers the passage; it shows "Looking up…" straight away. Nothing is saved unless you ask. From the result you can **Copy** it, or tap **Save as highlight** (always visible at the bottom of the result): that highlights the selection (always in blue for Define) and keeps the result as its note (tagged `#definition` or `#translation` in the reader), and adds it to the book note as `> > - word *-- result (Chapter, [p. 14](link))*`.

### Network use

This is the only feature that goes online, and only when you tap the button. The selected text is sent to Google Translate (`translate.googleapis.com`) to detect its language and translate it, and, for English words Google has no definition for, to Wiktionary (`en.wiktionary.org`) and the Free Dictionary API (`api.dictionaryapi.dev`) for the definition. Nothing else from your vault or books is sent.

## Syncing across devices

Reading position, highlights, notes, bookmarks, reading time, and finished state sync between devices that share the vault. Each device writes its own file to `Utilities/Omni Book Reader Mod/Sync/` (configurable in settings, under **Sync across devices → More**), and the plugin merges the other devices' files as they arrive. Every edit and deletion carries the time it was made, so edits made on several devices before they sync are combined by when they happened, and deletions carry over. If a book is open when a newer position arrives from another device, the reader moves there. Reading progress is written to the sync file at most every two minutes while reading, and right away when you close the book or leave the app.

With Obsidian Sync, turn on **Sync all other types** in Obsidian Sync's settings so the `.json` sync files are included. Any other file sync service works too. Use **ePub Reader: Sync reading data now** from the command palette to force a sync.

Display, typography and other reader preferences are kept on each device and never synced. Only **Merge adjacent highlights** and the reading sync switch and folder are shared through the plugin's `data.json`, merged setting by setting.

`Progress` is written by whichever device you read on (see above). The rest of the book note (the highlights callout and `Quotes`), and `Progress` for reading done on other devices, is written by the device with **Run background tasks on this device** turned on (on by default on desktop, off on mobile), once Obsidian Sync has been quiet for a minute. Highlights made on a phone or tablet reach the note when that device receives their sync file. Keep it on for one always-on device. **ePub Reader: Update book notes now** updates them straight away and says what changed. Every device must run version 1.1.38 or later.

## Markdown exports

Chapter exports are written only between `omni-book-reader` managed-block comments, so content written outside that block is preserved. Unchanged exports are not rewritten.

## Development

```powershell
npm install
npm run verify:quick
```

`verify:quick` runs lint, TypeScript checks, and the unit test suite. Before completing a change, run the full gate:

```powershell
npm run verify:full
```

The full gate also creates the production bundle and validates the release metadata and assets. Project specifications, architecture, design decisions, and execution-plan conventions are indexed in [`AGENTS.md`](AGENTS.md), [`ARCHITECTURE.md`](ARCHITECTURE.md), and [`docs/product-specs/index.md`](docs/product-specs/index.md).

The production artifacts loaded by Obsidian are `main.js`, `manifest.json`, and `styles.css`.

To verify and package a release exactly as GitHub Actions does:

```powershell
npm ci
npm run release:check
```

This creates `dist/main.js`, `dist/manifest.json`, and `dist/styles.css` for manual installation or a GitHub Release.
The generated `main.js` is not committed; GitHub Actions builds it and attaches all three files directly to the Release.

## Release process

1. Update the same semantic version in `manifest.json`, `package.json` and `package-lock.json`, and add it to `versions.json`.
2. Run `npm run release:check`.
3. Commit and push to `main`. If that version has no tag yet, GitHub Actions validates the build, creates the tag, and publishes the three plugin files as a GitHub Release. (Pushing a matching tag such as `1.2.0` yourself also works.)

For a local manual install, copy those three files into `<vault>/.obsidian/plugins/omni-book-reader-mod/`, then reload the plugin in Obsidian.

## License

MIT. See [LICENSE](LICENSE). Foliate and bundled dependency notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
