# Math Notes PDF Viewer

A single-page web app for reading LaTeX-generated PDF lecture notes, with
hover-preview popovers on internal cross-references so you never lose your
place clicking through to a theorem.

## Running

```bash
cd /path/to/webviewer
python -m http.server 8000
# then open http://localhost:8000
```

Any static-file server works (nginx, `npx serve`, etc.).  The viewer is
fully client-side; no backend required.

Open a PDF with the **Open PDF** button, drag-and-drop, or add
`?file=relative/path/to/notes.pdf` to the URL for a bookmarkable link
(same-origin only).

## Keyboard shortcuts

| Key | Action |
|-----|--------|
| `PageDown` / `Space` | Next page |
| `PageUp` / `Shift+Space` | Previous page |
| `Home` / `End` | First / last page |
| `Ctrl/Cmd` + `=` / `-` | Zoom in / out |
| `Ctrl/Cmd` + `0` | Reset to 100% |
| `/` | Focus the page-number input |
| `Escape` | Close preview popover |

## Updating the vendored PDF.js

1. Check the latest version: `npm view pdfjs-dist version`
2. Download the two build files:
   ```bash
   VERSION=x.y.z
   curl -L "https://unpkg.com/pdfjs-dist@$VERSION/build/pdf.min.mjs" \
        -o vendor/pdfjs/pdf.min.mjs
   curl -L "https://unpkg.com/pdfjs-dist@$VERSION/build/pdf.worker.min.mjs" \
        -o vendor/pdfjs/pdf.worker.min.mjs
   ```
3. Update the version comment in `src/main.js` for your own reference.

Current vendored version: **5.7.284**

## Architecture

```
src/main.js        Entry point. Loads PDF.js, wires modules together,
                   handles file loading (picker / drag-drop / ?file=).

src/viewer.js      Viewer class. Creates one placeholder <div> per page,
                   uses IntersectionObserver to render pages as they
                   scroll into view, and a scroll listener to evict
                   canvases that are > 3 viewport heights away.
                   Zoom: resets all placeholder sizes and re-queues
                   visible pages.

src/links.js       LinkLayer class. For each rendered page, reads
                   PDF.js link annotations, creates a transparent <a>
                   overlay over each one, resolves the destination
                   (named string → explicit array → {pageIndex,x,y}),
                   and hooks hover/click.

src/preview.js     Preview class. Manages the floating preview popover:
                   renders the destination page at a fixed 480 px width,
                   positions the popover with viewport-edge flipping,
                   and handles the pin/unpin lifecycle.

src/textRefs.js    TextRefLayer class (Phase 2). Walks the named-
                   destination table to build a display-name → dest
                   map, then scans each page's text layer with a regex
                   to find unlinked references and add hoverable spans.

src/cache.js       RenderCache class. LRU cache (capacity 20) keyed by
                   (pageIndex, physicalScale). Values are ImageBitmap
                   objects; eviction closes the bitmap to free GPU memory.

src/ui.js          Toolbar wiring: file picker, zoom select, page
                   indicator, dark/light toggle, Phase 2 toggle, and
                   all keyboard shortcuts.
```

### Where to extend

- **Add a new zoom level**: edit the `ZOOM_OPTIONS` array in `ui.js`.
- **Change preview size**: edit `PREVIEW_CSS_WIDTH` / `PREVIEW_MAX_HEIGHT` in `preview.js`.
- **Add more reference types**: extend `TYPE_DISPLAY` and the `REF_REGEX` in `textRefs.js`.
- **Change hover delay**: edit `HOVER_OPEN_DELAY_MS` in `links.js`.
- **Adjust cache size**: pass a different capacity to `new RenderCache(n)` in `main.js`.
- **Change cleanup threshold**: edit `CLEANUP_VIEWPORTS` in `viewer.js`.

## Known limitations

- **Encrypted PDFs**: password prompt works, but some encryption schemes
  (e.g. owner-only restrictions) may still allow rendering — PDF.js
  handles these transparently.
- **Non-hyperref links**: external URLs and non-hyperref internal links
  (e.g. from `\href`) produce link annotations but no named destination;
  these are silently skipped by the link layer.
- **Phase 2 false positives**: the text-layer regex can match references
  that exist as plain text but have no corresponding hyperref destination
  (e.g. "Theorem 1 in [Smith 2020]").  These are silently ignored
  (no overlay created), so false positives are invisible.
- **Very wide pages**: pages wider than the viewer container are scaled
  down by Fit Width; very tall pages (posters, A0) may make the preview
  popover feel small.
- **No text selection**: the PDF is rendered to canvas; text selection
  requires the PDF.js text layer, which this viewer does not enable in
  the main view (it would require careful z-index management with the
  link overlay layer).  Text selection is a natural Phase 3 addition.
- **`?file=` same-origin only**: browser security prevents loading
  cross-origin PDFs without CORS headers.
