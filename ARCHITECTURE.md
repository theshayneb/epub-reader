# Omni Book Reader Architecture

This document describes the current production architecture. Update it when a change alters module ownership, data flow, persistence, EPUB processing, or shipped artifacts.

## System context

Omni Book Reader is a local-first Obsidian plugin for EPUB 2/3 files. Obsidian owns the Vault, workspace, commands, and plugin lifecycle. `foliate-js` parses and renders EPUB publications. The plugin stores reader state through Obsidian's plugin data API and writes user-requested Markdown and media exports into the Vault.

The plugin does not require a backend service. EPUB content, reading state, annotations, and exports remain local unless the user's Obsidian setup synchronizes them externally. Reading data can follow the user across devices through per-device sync files in the vault, which any file sync service (such as Obsidian Sync) copies.

## Runtime structure

| Area | Primary modules | Responsibility |
| --- | --- | --- |
| Plugin shell | `src/main.ts` | Lifecycle, view registration, commands, protocol links, settings, and cross-view coordination |
| Reader | `src/reader-view.ts`, `src/reader-ui-state.ts`, `src/mobile-input.ts` | Reading UI, navigation, selection, annotations, overlays, mobile input, and reading statistics |
| Bookshelf | `src/bookshelf-view.ts`, `src/epub-cover.ts` | Vault EPUB discovery, cover extraction, filtering, sorting, and book management |
| Reading sync | `src/reading-sync.ts`, `src/reading-sync-model.ts`, `src/edit-records.ts` | Per-device sync files, edit times and tombstones, merge rules, and applying other devices' reading data |
| Book notes | `src/book-notes.ts` | The background device's updates to book notes (callout, `Progress`, `Quotes`) after Obsidian Sync settles |
| EPUB pipeline | `src/epub-loader.ts`, `src/epub-binary.ts`, `src/foliate-*.ts`, `src/blob-url-*.ts` | Load publications, normalize blob-backed resources, and adapt Foliate behavior for Obsidian desktop/mobile runtimes |
| Safety boundary | `src/sanitizer.ts` | Remove executable or remote publication content before it enters the rendered document |
| Layout and appearance | `src/reader-layout.ts`, `src/reader-style.ts`, `src/settings-ui.ts`, `src/settings-headings.ts`, `styles.css` | Reader layout, publication CSS, user settings (a page of folding headings, the same layout as the owner's other plugins; `tests/settings-screen.test.ts` lists every setting under its heading), and the plugin design system |
| State | `src/store.ts`, `src/local-book-storage.ts`, `src/defaults.ts`, `src/types.ts`, `src/legacy-plugin-data.ts` | Schema, normalization, persistence, defaults, and migration from earlier plugin directories |
| Exports | `src/annotation-documents.ts`, `src/chapter-export.ts`, `src/media-utils.ts` | Managed Markdown documents, chapter exports, images, filenames, and Vault writes |
| Utilities | `src/search-session.ts`, `src/utils.ts` | Stale-search protection, identifiers, paths, and shared guards |

Keep modules focused. `main.ts` coordinates Obsidian integration; it should not absorb reader or persistence implementation. `reader-view.ts` is currently the largest integration surface, so new independently testable behavior should normally live in a focused module and be called from the view.

## Core flows

### Open and render a book

1. Obsidian routes an `.epub` file to `OmniBookReaderView` through `src/main.ts`.
2. The reader loads the local file and constructs a Foliate publication.
3. Runtime adapters normalize blob-backed markup and resources across desktop and mobile.
4. The sanitizer removes dangerous elements, URLs, and unsupported publication behavior.
5. The reader applies user layout and typography settings, restores the saved position, and renders navigation state.

### Persist reader state

1. UI actions update the in-memory `ReaderDataStore` model.
2. Store normalization protects the persisted schema from malformed, legacy, or out-of-range values.
3. Book state is saved (debounced) to this device's IndexedDB; per-device settings to `app.saveLocalStorage`. Only shared settings go to `data.json`, read-merge-write, and only when one changes. See [`docs/design-docs/systems/device-storage.md`](docs/design-docs/systems/device-storage.md).
4. The store flushes pending changes at lifecycle boundaries where data loss would otherwise be possible. `onExternalSettingsChange` merges shared settings another device synced.

The schema is defined in `src/types.ts`. Any schema change must include normalization or migration behavior and tests for old or malformed data.

### Sync reading data across devices

1. Each device writes only its own `<sync folder>/<device id>.json`, holding its view of the merged reading data.
2. Local edits carry their own edit times and tombstones and are merged into the sync document with the same rules as other devices' data.
3. Other devices' files are merged when they arrive, the result is applied to the store in place, and open readers and bookshelves refresh. Receiving never rewrites this device's file.
4. Edits are written after a short pause; reading progress at most every two minutes, and at once on closing the book or backgrounding the app.

See [`docs/design-docs/systems/reading-sync.md`](docs/design-docs/systems/reading-sync.md) for the merge rules and ordering invariants.

### Arbitrate selection and navigation

Text selection and reader navigation share touch, pointer, keyboard, and wheel input. Selection has priority whenever a native selection, pending annotation selection, or short selection-settling guard is active.

Touch selection-handle drags never navigate. Desktop mouse edge-assisted selection may advance between pages only while the target remains in the same EPUB spine section. A chapter-boundary decision must happen before calling Foliate navigation so the current selection and viewport do not flash or jump. A post-navigation section check remains as a compatibility fallback when reliable paginator state is unavailable.

Physical left/right input is not the same as logical previous/next content in RTL publications. Direction-sensitive selection and page-turn changes must cover both LTR and RTL behavior. See [`docs/design-docs/systems/reader-selection-navigation.md`](docs/design-docs/systems/reader-selection-navigation.md) for the interaction invariants and test matrix.

### Export annotations and chapters

1. The reader gathers book metadata, CFIs, annotations, and content.
2. Export services render Markdown and copy required media into the Vault. Highlights and notes go into each book's own note, under its "Quotes & References" callout; see [`docs/design-docs/systems/annotation-documents.md`](docs/design-docs/systems/annotation-documents.md).
3. Generated chapter content is constrained by `omni-book-reader` managed-block markers; in book notes the plugin only rewrites its own highlight lines.
4. Existing user-authored content outside managed blocks is preserved, and unchanged exports are not rewritten.

Managed-block preservation is a product invariant. Changes to marker handling require focused regression tests.

## Security and compatibility constraints

- Treat every EPUB as untrusted input. Do not relax sanitizer behavior without tests and an explicit design decision.
- Do not introduce network requirements for core reading or interface assets.
- Preserve Obsidian desktop and mobile support; the manifest is not desktop-only.
- Do not depend on browser behavior that is unavailable in Obsidian's supported runtimes.
- Keep publication content isolated from the plugin shell and Obsidian APIs.
- Preserve user-controlled typography, zoom/reflow, selection, and accessibility behavior.
- Treat native selection as a navigation lock: taps, swipes, keys, wheels, and edge-turn assistance must not accidentally move the viewport while selection is active or settling.
- User-facing UI changes must follow the Obsidian-native interface guidelines in `AGENTS.md`.

## Build, test, and release

TypeScript under `src/` is bundled by `esbuild.config.mjs` into `main.js`. Obsidian loads exactly these repository-root artifacts:

- `main.js`
- `manifest.json`
- `styles.css`

`main.js` is generated locally and ignored by Git. A tagged source commit contains the build inputs; the release workflow creates `main.js` and attaches it directly to the GitHub Release with `manifest.json` and `styles.css`. See [`docs/design-docs/systems/release-artifacts.md`](docs/design-docs/systems/release-artifacts.md).

Vitest runs focused unit and DOM tests under `tests/`. ESLint covers source and package metadata, and TypeScript runs without emitting files.

- `npm run verify:quick`: lint, type-check, and run tests.
- `npm run verify:full`: run the quick gates, create the production bundle, and validate release metadata/assets.
- `npm run release:check`: run the release pipeline and package the three artifacts into `dist/`.

The GitHub release workflow uses Node.js 20 and `npm ci`. Local verification should use a supported Node version declared in `package.json`.
After uploading release files, the workflow also checks that GitHub's release-by-tag API consistently exposes `main.js`, `manifest.json`, and `styles.css`. This remote check catches releases whose assets exist by release ID but appear missing to version-based consumers.

## Change rules

Update this document in the same change when:

- a module gains or loses a system responsibility;
- a persistent field or migration path changes;
- the EPUB trust boundary or external I/O changes;
- build inputs, release artifacts, or verification gates change.

Record feature behavior and acceptance criteria in `docs/product-specs/`. Record implementation decisions and trade-offs in `docs/design-docs/`. Track temporary compromises in `docs/exec-plans/tech-debt.md`.
