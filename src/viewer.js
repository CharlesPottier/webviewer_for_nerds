// Main PDF viewer — continuous-scroll, lazy render/unload.
//
// Each page gets a placeholder <div> whose height is set from the PDF page
// dimensions before anything is rendered.  An IntersectionObserver fires
// when a placeholder enters a 500 px margin around the scroll container;
// we render the page then.  A throttled scroll listener evicts canvases that
// are more than CLEANUP_VIEWPORTS viewport heights away from the visible area.
//
// Scale vocabulary used throughout this file:
//   cssScale     – CSS px per PDF point  (what the user thinks of as "zoom")
//   physScale    – cssScale × devicePixelRatio  (actual canvas render scale)
//   The canvas element's CSS size is always (physW/DPR, physH/DPR) so the
//   browser scales it back to cssScale display size.

const RENDER_MARGIN_PX  = 500;    // px before viewport edge to trigger render
const CLEANUP_VIEWPORTS = 3;      // number of viewport heights before unloading
const HIGHLIGHT_MS      = 1000;   // duration of destination highlight flash (ms)

export class Viewer {
  #pdfDocument;
  #cache;
  #linkLayer  = null;
  #textRefLayer = null;

  #container;          // the scrollable wrapper div
  #pageContainers = []; // one div per page, in order
  #rendered    = new Set();    // pageIndex of pages with a live canvas
  #renderingNow = new Set();   // pageIndex of pages currently being rendered
  #renderTasks = new Map();    // pageIndex → PDF.js RenderTask (for cancellation)
  #pageDims    = [];            // [{widthPts, heightPts}] loaded lazily

  #cssScale    = 1.0;
  #observer    = null;
  #onPageChange = null; // callback(pageIndex) for UI updates

  constructor(container, pdfDocument, cache) {
    this.#container   = container;
    this.#pdfDocument = pdfDocument;
    this.#cache       = cache;
  }

  // ─── setup ────────────────────────────────────────────────────────────────

  setLinkLayer(ll)    { this.#linkLayer    = ll; }
  setTextRefLayer(trl) { this.#textRefLayer = trl; }
  onPageChange(cb)    { this.#onPageChange = cb; }

  async init() {
    // Use the first page to establish default dimensions.
    // Most LaTeX PDFs are uniform in size, so this is good enough as a
    // placeholder height for all pages before they are individually fetched.
    const firstPage = await this.#pdfDocument.getPage(1);
    const fv = firstPage.getViewport({ scale: 1 });
    // PDF.js getViewport({scale:1}) returns a viewport whose viewBox is
    // [x0, y0, width_pts, height_pts].  We just need width for Fit Width.
    const defaultWidthPts  = fv.viewBox ? fv.viewBox[2] : fv.width;
    const defaultHeightPts = fv.viewBox ? fv.viewBox[3] : fv.height;
    this.#cssScale = this.#fitWidthScale(defaultWidthPts);

    const n = this.#pdfDocument.numPages;
    this.#pageDims = new Array(n).fill({ widthPts: defaultWidthPts, heightPts: defaultHeightPts });

    for (let i = 0; i < n; i++) {
      const div = document.createElement('div');
      div.className = 'page-container';
      div.dataset.pageIndex = i;
      this.#container.appendChild(div);
      this.#pageContainers[i] = div;
      this.#applyPlaceholderSize(i);
    }

    this.#setupObserver();
    this.#setupCleanup();
    this.#setupNavigateEvent();
  }

  // ─── zoom ─────────────────────────────────────────────────────────────────

  get cssScale() { return this.#cssScale; }

  async setScale(newScale, anchor = null) {
    // `anchor` is an optional pageIndex to try to keep centred in the viewport.
    if (Math.abs(newScale - this.#cssScale) < 1e-6) return;

    // Remember the page currently visible so we can restore scroll position.
    const anchorPage = anchor ?? this.#currentPageIndex();
    const anchorContainer = this.#pageContainers[anchorPage];

    // How far into the anchor page was the viewport top?
    const offsetIntoPage = this.#container.scrollTop - anchorContainer.offsetTop;
    const oldCssScale = this.#cssScale;
    this.#cssScale = newScale;

    // Cancel all in-progress renders — they used the old scale.
    for (const [pi, task] of this.#renderTasks) {
      task.cancel();
      this.#renderTasks.delete(pi);
      this.#renderingNow.delete(pi);
    }

    // Resize every placeholder to the new scale, clear live canvases.
    // #freePage(i, true) already calls #applyPlaceholderSize; for unrendered
    // pages we call it directly.
    for (let i = 0; i < this.#pageContainers.length; i++) {
      if (this.#rendered.has(i)) {
        this.#freePage(i, true); // clears DOM and re-applies placeholder size
      } else {
        this.#applyPlaceholderSize(i);
      }
    }

    // Restore scroll position proportionally.
    const newOffsetIntoPage = offsetIntoPage * (newScale / oldCssScale);
    this.#container.scrollTop = anchorContainer.offsetTop + newOffsetIntoPage;

    // The observer will fire for newly visible pages automatically.
  }

  fitWidth() {
    const dims = this.#pageDims[this.#currentPageIndex()] ?? this.#pageDims[0];
    return this.#fitWidthScale(dims.widthPts);
  }

  fitPage() {
    const dims = this.#pageDims[this.#currentPageIndex()] ?? this.#pageDims[0];
    const sw = this.#fitWidthScale(dims.widthPts);
    const sh = (this.#container.clientHeight - 16) / dims.heightPts;
    return Math.min(sw, sh);
  }

  // ─── navigation ───────────────────────────────────────────────────────────

  scrollToPage(pageIndex, smooth = true) {
    const c = this.#pageContainers[pageIndex];
    if (!c) return;
    this.#container.scrollTo({
      top: c.offsetTop,
      behavior: smooth ? 'smooth' : 'instant',
    });
  }

  // Navigate to a specific location in PDF space and flash a highlight.
  scrollToDestination({ pageIndex, x, y }) {
    const c = this.#pageContainers[pageIndex];
    if (!c) return;

    const dims = this.#pageDims[pageIndex];
    let targetTop = c.offsetTop;

    if (y != null) {
      // PDF y from bottom → CSS px from page top
      const destCssPx = (dims.heightPts - y) * this.#cssScale;
      // Centre the destination in the viewport.
      targetTop = c.offsetTop + destCssPx - this.#container.clientHeight / 2;
    }

    this.#container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    this.#flashHighlight(pageIndex, x, y);
  }

  currentPageIndex() { return this.#currentPageIndex(); }

  get pageCount() { return this.#pdfDocument.numPages; }

  // ─── private: render ──────────────────────────────────────────────────────

  async #renderPage(pageIndex) {
    if (this.#renderingNow.has(pageIndex) || this.#rendered.has(pageIndex)) return;
    this.#renderingNow.add(pageIndex);

    const container = this.#pageContainers[pageIndex];

    let page;
    try {
      page = await this.#pdfDocument.getPage(pageIndex + 1); // PDF.js is 1-indexed
    } catch {
      this.#showPageError(container, pageIndex);
      this.#renderingNow.delete(pageIndex);
      return;
    }

    // Update actual dims in case this page differs from the default.
    const physViewport = page.getViewport({ scale: this.#physScale() });
    const cssViewport  = page.getViewport({ scale: this.#cssScale });
    this.#pageDims[pageIndex] = {
      widthPts:  page.view[2],
      heightPts: page.view[3],
    };
    // Update placeholder size to match real page dimensions.
    this.#applyPlaceholderSize(pageIndex);

    // Check cache first.
    let entry = this.#cache.get(pageIndex, this.#physScale());

    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width   = '100%';   // CSS: fills the container width
    canvas.style.height  = 'auto';

    if (entry) {
      canvas.width  = entry.physW;
      canvas.height = entry.physH;
      canvas.getContext('2d').drawImage(entry.bitmap, 0, 0);
    } else {
      canvas.width  = physViewport.width;
      canvas.height = physViewport.height;
      const ctx = canvas.getContext('2d');

      const task = page.render({ canvasContext: ctx, viewport: physViewport });
      this.#renderTasks.set(pageIndex, task);

      try {
        await task.promise;
      } catch (err) {
        this.#renderTasks.delete(pageIndex);
        this.#renderingNow.delete(pageIndex);
        if (err.name === 'RenderingCancelledException') return;
        this.#showPageError(container, pageIndex);
        return;
      }
      this.#renderTasks.delete(pageIndex);

      // Store bitmap in cache for preview reuse.
      const bmp = await createImageBitmap(canvas);
      this.#cache.set(pageIndex, this.#physScale(), {
        bitmap: bmp,
        physW: canvas.width,
        physH: canvas.height,
      });
    }

    // Abort if scale changed while we were awaiting.
    if (this.#renderingNow.has(pageIndex) === false) return;

    // Clear placeholder content and insert canvas.
    container.innerHTML = '';
    container.appendChild(canvas);
    this.#rendered.add(pageIndex);
    this.#renderingNow.delete(pageIndex);

    // Add link overlay using CSS-scale viewport (so rects come back in CSS px).
    if (this.#linkLayer) {
      await this.#linkLayer.renderLinksForPage(page, container, cssViewport);
    }

    // Add text ref overlay (Phase 2) if enabled.
    if (this.#textRefLayer?.isEnabled) {
      await this.#textRefLayer.scanPage(page, container, cssViewport);
    }
  }

  #freePage(pageIndex, clearDOM = true) {
    // Cancel any in-progress render.
    const task = this.#renderTasks.get(pageIndex);
    if (task) {
      task.cancel();
      this.#renderTasks.delete(pageIndex);
      this.#renderingNow.delete(pageIndex);
    }

    if (!this.#rendered.has(pageIndex)) return;
    this.#rendered.delete(pageIndex);

    if (!clearDOM) return;

    const container = this.#pageContainers[pageIndex];
    // Resize canvas to 0 before removal — frees GPU memory held by WebGL context.
    const canvas = container.querySelector('canvas');
    if (canvas) { canvas.width = 0; canvas.height = 0; }
    // Restore placeholder (blank div with correct size).
    container.innerHTML = '';
    this.#applyPlaceholderSize(pageIndex);
  }

  // ─── private: observers ───────────────────────────────────────────────────

  #setupObserver() {
    this.#observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const pi = Number(entry.target.dataset.pageIndex);
          if (entry.isIntersecting) {
            this.#renderPage(pi);
            this.#onPageChange?.(pi);
          }
        }
      },
      {
        root: this.#container,
        rootMargin: `${RENDER_MARGIN_PX}px 0px`,
        threshold: 0,
      },
    );

    for (const c of this.#pageContainers) this.#observer.observe(c);
  }

  #setupCleanup() {
    let ticking = false;
    this.#container.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        this.#cleanupFarPages();
        this.#updateCurrentPage();
        ticking = false;
      });
    }, { passive: true });
  }

  #cleanupFarPages() {
    const scrollTop = this.#container.scrollTop;
    const vpH       = this.#container.clientHeight;
    const threshold = CLEANUP_VIEWPORTS * vpH;

    for (const pi of this.#rendered) {
      const c = this.#pageContainers[pi];
      const top    = c.offsetTop;
      const bottom = top + c.offsetHeight;
      const distAbove = scrollTop - bottom;
      const distBelow = top - (scrollTop + vpH);
      if (distAbove > threshold || distBelow > threshold) {
        this.#freePage(pi);
      }
    }
  }

  #setupNavigateEvent() {
    document.addEventListener('pdf:navigate', e => {
      this.scrollToDestination(e.detail);
    });
  }

  // ─── private: helpers ─────────────────────────────────────────────────────

  #physScale() {
    return this.#cssScale * devicePixelRatio;
  }

  #fitWidthScale(pageWidthPts) {
    // Leave a small side margin (16px each side).
    const available = this.#container.clientWidth - 32;
    return available / pageWidthPts;
  }

  #applyPlaceholderSize(pageIndex) {
    const dims = this.#pageDims[pageIndex];
    const c = this.#pageContainers[pageIndex];
    c.style.width  = (dims.widthPts  * this.#cssScale) + 'px';
    c.style.height = (dims.heightPts * this.#cssScale) + 'px';
  }

  // The page whose top is closest to the current scroll position.
  #currentPageIndex() {
    const scrollTop = this.#container.scrollTop;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < this.#pageContainers.length; i++) {
      const dist = Math.abs(this.#pageContainers[i].offsetTop - scrollTop);
      if (dist < bestDist) { bestDist = dist; best = i; }
    }
    return best;
  }

  #updateCurrentPage() {
    this.#onPageChange?.(this.#currentPageIndex());
  }

  #flashHighlight(pageIndex, pdfX, pdfY) {
    const c = this.#pageContainers[pageIndex];
    const dims = this.#pageDims[pageIndex];

    const hl = document.createElement('div');
    hl.className = 'destination-highlight';

    if (pdfX != null && pdfY != null) {
      // Show a small box around the destination point.
      const cssX = pdfX * this.#cssScale;
      const cssY = (dims.heightPts - pdfY) * this.#cssScale;
      hl.style.left   = Math.max(0, cssX - 8) + 'px';
      hl.style.top    = Math.max(0, cssY - 4) + 'px';
      hl.style.width  = '200px';
      hl.style.height = '24px';
    } else {
      // Highlight the full page width at the top.
      hl.style.left   = '0';
      hl.style.top    = '0';
      hl.style.width  = '100%';
      hl.style.height = '32px';
    }

    c.appendChild(hl);
    // The CSS animation (highlight-fade) handles the visual fade.
    setTimeout(() => hl.remove(), HIGHLIGHT_MS + 100);
  }

  #showPageError(container, pageIndex) {
    this.#renderingNow.delete(pageIndex);
    container.innerHTML =
      `<div class="page-error">Could not render page ${pageIndex + 1}</div>`;
  }
}
