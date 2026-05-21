// Link annotation overlay layer.
//
// PDF.js exposes per-page annotations via page.getAnnotations().  For each
// Link annotation we create a transparent <a> element in an overlay div
// that is positioned over the annotation rectangle.  Hover → preview popover;
// click → scroll to destination (or pin the popover if it is already open).
//
// Coordinate conversion:
//   annotation.rect = [x1_pdf, y1_pdf, x2_pdf, y2_pdf] in PDF user space
//   viewport.convertToViewportRectangle(rect) → [x1, y1, x2, y2] in CSS px
//   (when the viewport was created with scale = cssScale rather than
//    physicalScale = cssScale × DPR, the result is already in CSS px)

export const HOVER_OPEN_DELAY_MS    = 350;
const HIGHLIGHT_DURATION_MS = 1000;

export class LinkLayer {
  #pdfDocument;
  #preview;
  #viewer;

  constructor(pdfDocument, preview, viewer) {
    this.#pdfDocument = pdfDocument;
    this.#preview     = preview;
    this.#viewer      = viewer;
  }

  // Called by viewer.js after a page canvas is added to the DOM.
  // `viewport` must have been created with scale = cssScale (not physicalScale),
  // so that convertToViewportRectangle returns CSS-pixel coordinates.
  async renderLinksForPage(page, pageContainer, cssViewport) {
    let annotations;
    try {
      annotations = await page.getAnnotations();
    } catch {
      return;
    }

    const links = annotations.filter(a => a.subtype === 'Link' && a.dest);
    if (links.length === 0) return;

    const overlayEl = document.createElement('div');
    overlayEl.className = 'link-overlay';

    for (const ann of links) {
      const el = await this.#createAnchor(ann, cssViewport);
      if (el) overlayEl.appendChild(el);
    }

    pageContainer.appendChild(overlayEl);
  }

  // ─── private ──────────────────────────────────────────────────────────────

  async #createAnchor(annotation, viewport) {
    let destInfo;
    try {
      destInfo = await this.#resolveDestination(annotation.dest);
    } catch {
      return null;
    }
    if (!destInfo) return null;

    // Convert PDF rect to CSS-px rect in the page's coordinate frame.
    const [x1v, y1v, x2v, y2v] = viewport.convertToViewportRectangle(annotation.rect);
    const left   = Math.min(x1v, x2v);
    const top    = Math.min(y1v, y2v);
    const width  = Math.abs(x2v - x1v);
    const height = Math.abs(y2v - y1v);

    const el = document.createElement('a');
    el.className = 'link-annotation';
    el.href = '#';
    el.setAttribute('aria-label', `Jump to page ${destInfo.pageIndex + 1}`);
    el.style.cssText =
      `position:absolute;left:${left}px;top:${top}px;` +
      `width:${width}px;height:${height}px;cursor:pointer;`;

    // Store for potential use by external code (e.g. text ref layer).
    el.dataset.pageIndex = destInfo.pageIndex;

    let hoverTimer = null;

    el.addEventListener('mouseenter', () => {
      hoverTimer = setTimeout(() => {
        this.#preview.show(destInfo, el);
      }, HOVER_OPEN_DELAY_MS);
    });

    el.addEventListener('mouseleave', () => {
      clearTimeout(hoverTimer);
      this.#preview.startHideTimer();
    });

    el.addEventListener('click', (e) => {
      e.preventDefault();
      clearTimeout(hoverTimer);
      if (this.#preview.isVisibleFor(destInfo)) {
        // Popover already open for this dest → pin it.
        this.#preview.pin();
      } else {
        this.#preview.hide(true);
        this.#viewer.scrollToDestination(destInfo);
      }
    });

    return el;
  }

  // Resolve a PDF destination to {pageIndex, x, y, zoom}.
  // dest can be:
  //   string  → named destination (look up in pdfDocument)
  //   array   → explicit destination [pageRef, {name}, ...args]
  async #resolveDestination(dest) {
    let arr;
    if (typeof dest === 'string') {
      arr = await this.#pdfDocument.getDestination(dest);
    } else if (Array.isArray(dest)) {
      arr = dest;
    }
    if (!arr || arr.length < 2) return null;

    const [pageRef, fitObj, ...args] = arr;

    // pageRef is a page dictionary reference {num, gen} or a page index.
    let pageIndex;
    if (typeof pageRef === 'number') {
      pageIndex = pageRef;
    } else {
      pageIndex = await this.#pdfDocument.getPageIndex(pageRef);
    }

    // Extract x/y from the fit type.  All values in PDF user space (pts).
    let x = null, y = null, zoom = null;
    const fit = fitObj?.name ?? fitObj;

    switch (fit) {
      case 'XYZ':
        [x, y, zoom] = args;
        break;
      case 'FitH':
      case 'FitBH':
        [y] = args;
        break;
      case 'FitV':
      case 'FitBV':
        [x] = args;
        break;
      case 'FitR':
        // [left, bottom, right, top] — use bottom-left corner
        [x, y] = args;
        break;
      // 'Fit', 'FitB' — no coordinates, scroll to page top
    }

    return { pageIndex, x, y, zoom };
  }
}
