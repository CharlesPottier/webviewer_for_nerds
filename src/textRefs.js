// Phase 2 — text-layer reference detection.
//
// hyperref names PDF destinations predictably: "theorem.3.2.1", "lemma.4.1",
// "equation.5", "section.2.3", etc.  We walk getDestinations(), parse the
// names into human-readable forms ("Theorem 3.2.1"), and store a lookup map.
//
// Then for each rendered page we run a regex over the PDF text layer to find
// references like "Theorem 3.2.1" or "(see Lemma 4.1)" that have no
// corresponding link annotation, and underlay a hoverable element.
//
// Text layer coordinate math:
//   Each text item has:
//     transform = [a, b, c, d, tx, ty]  (PDF user space, y from bottom)
//     width, height                      (in user-space units)
//   viewport.convertToViewportPoint(tx, ty) → (canvas_x, canvas_y) in CSS px
//   (when viewport was created at cssScale, not physicalScale)
//
// We don't show any visual feedback for references that don't resolve — that
// would create distracting underlines for every "Figure 1" in an unrelated
// context.

import { HOVER_OPEN_DELAY_MS } from './links.js';

// Maps hyperref destination type prefix → display names to try.
const TYPE_DISPLAY = {
  theorem:      ['Theorem', 'Thm.'],
  lemma:        ['Lemma'],
  proposition:  ['Proposition', 'Prop.'],
  corollary:    ['Corollary', 'Cor.'],
  definition:   ['Definition', 'Def.'],
  remark:       ['Remark', 'Rem.'],
  example:      ['Example', 'Ex.'],
  exercise:     ['Exercise'],
  equation:     ['Equation', 'Eq.'],
  section:      ['Section', 'Sec.', '§'],
  chapter:      ['Chapter', 'Ch.'],
  figure:       ['Figure', 'Fig.'],
  table:        ['Table'],
};

// Regex covering the common reference forms.
const REF_REGEX = /\b(Theorem|Lemma|Proposition|Corollary|Definition|Remark|Example|Exercise|Equation|Eq\.|Section|Sec\.|Chapter|Figure|Fig\.|Table)\s+(\d+(?:\.\d+)*)\b/gi;

export class TextRefLayer {
  #pdfDocument;
  #preview;
  #labelIndex = new Map(); // normalize(displayText) → destInfo
  #indexReady = false;
  isEnabled   = true;

  constructor(pdfDocument, preview) {
    this.#pdfDocument = pdfDocument;
    this.#preview     = preview;
  }

  // Start building the label index asynchronously.
  async buildIndex() {
    try {
      await this.#buildIndex();
    } catch (err) {
      console.warn('[textRefs] index build failed:', err);
    }
    // Dump to console for debugging (the user can inspect which labels were found).
    console.debug('[textRefs] label index:', Object.fromEntries(this.#labelIndex));
    this.#indexReady = true;
  }

  // Add hoverable overlays for unlinked references on this page.
  // Must be called after the link layer so we don't double-cover annotated links.
  async scanPage(page, container, cssViewport) {
    if (!this.isEnabled || !this.#indexReady) return;

    let textContent;
    try {
      textContent = await page.getTextContent();
    } catch {
      return;
    }

    const items = textContent.items.filter(item => item.str?.trim());
    if (items.length === 0) return;

    // Build a flat string and track which character range belongs to each item.
    let flat = '';
    const ranges = []; // [{start, end, item}]
    for (const item of items) {
      const start = flat.length;
      flat += item.str;
      ranges.push({ start, end: flat.length, item });
      flat += ' '; // separator for word boundaries
    }

    REF_REGEX.lastIndex = 0;
    let match;
    while ((match = REF_REGEX.exec(flat)) !== null) {
      const [fullMatch, typePart, numPart] = match;
      const destInfo = this.#labelIndex.get(this.#normalize(`${typePart} ${numPart}`));
      if (!destInfo) continue; // no matching dest → skip silently

      // Find text items that overlap this match character range.
      const mStart = match.index;
      const mEnd   = match.index + fullMatch.length;
      const overlapping = ranges.filter(r => r.end > mStart && r.start < mEnd);
      if (overlapping.length === 0) continue;

      // Don't create an overlay if the link layer already covered this area.
      const rect = this.#itemsToViewportRect(overlapping.map(r => r.item), cssViewport);
      if (!rect) continue;

      this.#createRefElement(rect, destInfo, container, fullMatch);
    }
  }

  // ─── private ──────────────────────────────────────────────────────────────

  async #buildIndex() {
    const destinations = await this.#pdfDocument.getDestinations();
    // destinations: { name: destArray, ... }
    for (const [name, destArray] of Object.entries(destinations)) {
      // hyperref format: "typename.n.n.n" e.g. "theorem.3.2.1"
      const m = name.match(/^([a-z]+)\.(\d+(?:\.\d+)*)$/i);
      if (!m) continue;

      const [, typePart, numPart] = m;
      const displays = TYPE_DISPLAY[typePart.toLowerCase()];
      if (!displays) continue;

      let destInfo;
      try {
        destInfo = await this.#resolveDestArray(destArray);
      } catch { continue; }
      if (!destInfo) continue;

      for (const display of displays) {
        this.#labelIndex.set(this.#normalize(`${display} ${numPart}`), destInfo);
      }
    }
  }

  async #resolveDestArray(arr) {
    if (!arr || arr.length < 2) return null;
    const [pageRef, fitObj, ...args] = arr;

    let pageIndex;
    if (typeof pageRef === 'number') {
      pageIndex = pageRef;
    } else {
      pageIndex = await this.#pdfDocument.getPageIndex(pageRef);
    }

    let x = null, y = null;
    const fit = fitObj?.name ?? fitObj;
    switch (fit) {
      case 'XYZ':  [x, y] = args; break;
      case 'FitH': [y]    = args; break;
      case 'FitV': [x]    = args; break;
      case 'FitR': [x, y] = args; break;
    }
    return { pageIndex, x, y };
  }

  // Convert text items' transforms to a bounding rect in CSS px (viewport space).
  #itemsToViewportRect(items, viewport) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

    for (const item of items) {
      const [a, b, c, d, tx, ty] = item.transform;
      // The text baseline is at (tx, ty) in PDF space.
      // We compute all four corners of the item's bounding box.
      const w = item.width  ?? 0;
      const h = item.height ?? 8; // fallback for items with no height

      const corners = [
        [tx,     ty],
        [tx + w, ty],
        [tx + w, ty + h],
        [tx,     ty + h],
      ];

      for (const [px, py] of corners) {
        const [vx, vy] = viewport.convertToViewportPoint(px, py);
        if (vx < minX) minX = vx; if (vx > maxX) maxX = vx;
        if (vy < minY) minY = vy; if (vy > maxY) maxY = vy;
      }
    }

    if (!isFinite(minX)) return null;
    return { left: minX, top: minY, width: maxX - minX, height: maxY - minY };
  }

  #createRefElement(rect, destInfo, container, label) {
    const el = document.createElement('span');
    el.className = 'text-ref-overlay';
    el.title = label;
    el.style.cssText =
      `position:absolute;left:${rect.left}px;top:${rect.top}px;` +
      `width:${rect.width}px;height:${rect.height}px;cursor:pointer;`;

    let hoverTimer = null;

    el.addEventListener('mouseenter', () => {
      el.classList.add('text-ref-hover');
      hoverTimer = setTimeout(() => {
        this.#preview.show(destInfo, el);
      }, HOVER_OPEN_DELAY_MS);
    });

    el.addEventListener('mouseleave', () => {
      el.classList.remove('text-ref-hover');
      clearTimeout(hoverTimer);
      this.#preview.startHideTimer();
    });

    el.addEventListener('click', (e) => {
      e.preventDefault();
      clearTimeout(hoverTimer);
      if (this.#preview.isVisibleFor(destInfo)) {
        this.#preview.pin();
      } else {
        this.#preview.hide(true);
        document.dispatchEvent(new CustomEvent('pdf:navigate', { detail: destInfo }));
      }
    });

    container.appendChild(el);
  }

  #normalize(text) {
    return text.toLowerCase().replace(/\s+/g, ' ').trim();
  }
}
