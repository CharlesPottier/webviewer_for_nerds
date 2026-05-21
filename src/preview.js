// Hover-preview popover.
//
// Coordinate systems encountered here:
//
//   PDF space     – origin bottom-left, y increases up, units = points (pt)
//   Canvas space  – origin top-left, y increases down, units = physical pixels
//                   (physicalScale = cssScale × devicePixelRatio)
//   CSS space     – origin top-left, y increases down, units = CSS px
//                   (canvas CSS size = physicalSize / devicePixelRatio)
//   Viewport space – same as CSS space but relative to the browser viewport
//                   (getBoundingClientRect lives here)
//
// The key conversions needed for preview scroll position:
//   destCanvasY = (pageHeight_pts − dest_y_pts) × previewPhysicalScale
//   (flip because PDF y grows up but canvas y grows down)

const PREVIEW_CSS_WIDTH  = 620;   // CSS px — width of the preview panel
const PREVIEW_MAX_HEIGHT = 560;   // CSS px — max height before scroll kicks in
const CLOSE_GRACE_MS     = 200;   // ms the cursor can be "in the air" between link and popover
const POPOVER_GAP        = 10;    // CSS px gap between trigger rect and popover edge
const VIEWPORT_MARGIN    = 8;     // CSS px minimum distance from viewport edges

export class Preview {
  #pdfDocument;
  #cache;
  #viewer; // used to check scroll position, not to mutate
  #popoverEl;
  #canvasEl;
  #closeBtn;
  #errorEl;
  #labelEl;
  #scrollEl;
  #currentDest = null;  // {pageIndex, x, y, zoom} currently shown
  #isPinned    = false;
  #hideTimer   = null;
  #activeRenderTask = null; // so we can cancel mid-render on rapid hover changes

  constructor(pdfDocument, cache, viewer) {
    this.#pdfDocument = pdfDocument;
    this.#cache       = cache;
    this.#viewer      = viewer;
    this.#buildDOM();
  }

  // ─── public API ───────────────────────────────────────────────────────────

  /** Show the popover for destInfo, anchored near triggerEl. */
  async show(destInfo, triggerEl) {
    if (this.#isPinned) return;

    clearTimeout(this.#hideTimer);
    this.#currentDest = destInfo;

    // Position before content arrives so it appears in the right place.
    this.#popoverEl.hidden = false;
    this.#positionPopover(triggerEl);

    await this.#renderDest(destInfo);
  }

  /** Start the grace-period hide timer (called when cursor leaves the trigger). */
  startHideTimer() {
    if (this.#isPinned) return;
    clearTimeout(this.#hideTimer);
    this.#hideTimer = setTimeout(() => this.hide(false), CLOSE_GRACE_MS);
  }

  /** Cancel a pending hide (called when cursor enters the popover itself). */
  cancelHideTimer() {
    clearTimeout(this.#hideTimer);
  }

  hide(force = false) {
    if (this.#isPinned && !force) return;
    clearTimeout(this.#hideTimer);
    this.#popoverEl.hidden = true;
    this.#isPinned    = false;
    this.#currentDest = null;
    // Cancel any in-flight render so we don't update a hidden popover.
    this.#activeRenderTask?.cancel?.();
    this.#activeRenderTask = null;
  }

  pin() {
    this.#isPinned = true;
    this.#closeBtn.hidden = false;
    this.#popoverEl.classList.add('pinned');
  }

  /** Returns true if the popover is currently showing destInfo. */
  isVisibleFor(destInfo) {
    if (this.#popoverEl.hidden) return false;
    return this.#currentDest?.pageIndex === destInfo.pageIndex &&
           this.#currentDest?.x === destInfo.x &&
           this.#currentDest?.y === destInfo.y;
  }

  isVisible() {
    return !this.#popoverEl.hidden;
  }

  // ─── DOM construction ─────────────────────────────────────────────────────

  #buildDOM() {
    this.#popoverEl = document.createElement('div');
    this.#popoverEl.id = 'preview-popover';
    this.#popoverEl.hidden = true;
    this.#popoverEl.setAttribute('role', 'tooltip');

    this.#closeBtn = document.createElement('button');
    this.#closeBtn.id = 'preview-close';
    this.#closeBtn.textContent = '✕';
    this.#closeBtn.title = 'Close preview (Escape)';
    this.#closeBtn.hidden = true;
    this.#closeBtn.addEventListener('click', () => this.hide(true));

    const label = document.createElement('div');
    label.id = 'preview-label';

    const scroll = document.createElement('div');
    scroll.id = 'preview-scroll';

    this.#canvasEl = document.createElement('canvas');
    this.#canvasEl.id = 'preview-canvas';

    this.#errorEl = document.createElement('div');
    this.#errorEl.id = 'preview-error';
    this.#errorEl.hidden = true;

    scroll.appendChild(this.#canvasEl);
    scroll.appendChild(this.#errorEl);
    this.#popoverEl.appendChild(this.#closeBtn);
    this.#popoverEl.appendChild(label);
    this.#popoverEl.appendChild(scroll);
    document.body.appendChild(this.#popoverEl);

    this.#labelEl  = label;
    this.#scrollEl = scroll;

    // Keep popover alive while the cursor is over it.
    this.#popoverEl.addEventListener('mouseenter', () => this.cancelHideTimer());
    this.#popoverEl.addEventListener('mouseleave', () => this.startHideTimer());
  }

  // ─── rendering ────────────────────────────────────────────────────────────

  async #renderDest(destInfo) {
    const { pageIndex, x, y } = destInfo;

    this.#labelEl.textContent = `Page ${pageIndex + 1}`;
    this.#canvasEl.hidden  = true;
    this.#errorEl.hidden   = true;

    // Preview physical scale: choose a scale that makes the page
    // exactly PREVIEW_CSS_WIDTH CSS px wide.
    let page;
    try {
      page = await this.#pdfDocument.getPage(pageIndex + 1);
    } catch {
      this.#showError(pageIndex);
      return;
    }

    const pageWidthPts  = page.view[2];  // pts (usually 612 for US letter)
    const pageHeightPts = page.view[3];  // pts (usually 792)
    const cssPxPerPt    = PREVIEW_CSS_WIDTH / pageWidthPts;
    const physScale     = cssPxPerPt * devicePixelRatio;

    // Check cache first; fall back to rendering.
    let entry = this.#cache.get(pageIndex, physScale);
    if (!entry) {
      // Maybe the main view rendered this page at a close enough scale.
      entry = this.#cache.getApproximate(pageIndex, physScale, 0.15);
    }

    let bitmap, physW, physH;

    if (entry) {
      ({ bitmap, physW, physH } = entry);
    } else {
      // Render fresh at preview scale.
      const viewport = page.getViewport({ scale: physScale });
      const offscreen = new OffscreenCanvas(viewport.width, viewport.height);
      const ctx = offscreen.getContext('2d');

      const task = page.render({ canvasContext: ctx, viewport });
      this.#activeRenderTask = task;

      try {
        await task.promise;
      } catch (err) {
        if (err.name === 'RenderingCancelledException') return;
        this.#showError(pageIndex);
        return;
      } finally {
        this.#activeRenderTask = null;
      }

      bitmap = await createImageBitmap(offscreen);
      physW  = offscreen.width;
      physH  = offscreen.height;
      this.#cache.set(pageIndex, physScale, { bitmap, physW, physH });
    }

    // If the popover was hidden or moved to a different dest while we awaited, bail.
    if (this.#currentDest !== destInfo) return;

    // Draw bitmap into the visible canvas.
    const cssW = Math.round(physW / devicePixelRatio);
    const cssH = Math.round(physH / devicePixelRatio);

    this.#canvasEl.width  = physW;
    this.#canvasEl.height = physH;
    this.#canvasEl.style.width  = cssW + 'px';
    this.#canvasEl.style.height = cssH + 'px';
    this.#canvasEl.getContext('2d').drawImage(bitmap, 0, 0);
    this.#canvasEl.hidden = false;

    // Scroll the preview panel so the destination y is near the top.
    // PDF y is from the bottom; canvas y is from the top.
    if (y != null) {
      const destCanvasPx = (pageHeightPts - y) * cssPxPerPt;
      this.#scrollEl.scrollTop = Math.max(0, destCanvasPx - 40);
    } else {
      this.#scrollEl.scrollTop = 0;
    }
  }

  #showError(pageIndex) {
    this.#canvasEl.hidden  = true;
    this.#errorEl.hidden   = false;
    this.#errorEl.textContent = `Could not load preview for page ${pageIndex + 1}.`;
  }

  // ─── positioning ──────────────────────────────────────────────────────────

  // Position the popover near the trigger element, flipping sides if it would
  // overflow the viewport.  We prefer: right of the trigger, top-aligned.
  #positionPopover(triggerEl) {
    const tr  = triggerEl.getBoundingClientRect();
    const vpW = document.documentElement.clientWidth;
    const vpH = document.documentElement.clientHeight;

    const popW = PREVIEW_CSS_WIDTH + 2; // +2 for border
    const popH = PREVIEW_MAX_HEIGHT + 40; // label + scroll area

    // Horizontal: prefer right of trigger, flip to left if needed.
    let left = tr.right + POPOVER_GAP;
    if (left + popW > vpW - VIEWPORT_MARGIN) {
      left = tr.left - popW - POPOVER_GAP;
    }
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, vpW - popW - VIEWPORT_MARGIN));

    // Vertical: try top-aligning with trigger, shift up if it clips the bottom.
    let top = tr.top;
    if (top + popH > vpH - VIEWPORT_MARGIN) {
      top = vpH - popH - VIEWPORT_MARGIN;
    }
    top = Math.max(VIEWPORT_MARGIN, top);

    this.#popoverEl.style.left = left + 'px';
    this.#popoverEl.style.top  = top  + 'px';
  }
}
