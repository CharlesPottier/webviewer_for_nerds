// LRU render cache for page bitmaps.
//
// Map insertion order acts as the LRU queue: the first entry is the
// least recently used, the last is the most recently used.  On every
// access we delete+re-insert to push the entry to the back.
//
// We store ImageBitmap rather than a canvas element because ImageBitmap
// lives on the GPU, copies via drawImage are fast, and multiple canvases
// can consume the bitmap without fighting over a shared DOM node.

export class RenderCache {
  #capacity;
  #store; // Map<string, {bitmap, physW, physH}>

  constructor(capacity = 20) {
    this.#capacity = capacity;
    this.#store = new Map();
  }

  // ─── key helpers ──────────────────────────────────────────────────────────

  static key(pageIndex, scale) {
    // Round scale to 3 dp so tiny floating-point differences don't miss.
    return `${pageIndex}:${scale.toFixed(3)}`;
  }

  // ─── public API ───────────────────────────────────────────────────────────

  get(pageIndex, scale) {
    const k = RenderCache.key(pageIndex, scale);
    if (!this.#store.has(k)) return null;
    // Promote to MRU position by re-inserting at the end.
    const v = this.#store.get(k);
    this.#store.delete(k);
    this.#store.set(k, v);
    return v;
  }

  set(pageIndex, scale, value) {
    const k = RenderCache.key(pageIndex, scale);
    if (this.#store.has(k)) {
      this.#free(this.#store.get(k));
      this.#store.delete(k);
    } else if (this.#store.size >= this.#capacity) {
      // Evict the LRU entry (first in Map iteration order).
      const lruKey = this.#store.keys().next().value;
      this.#free(this.#store.get(lruKey));
      this.#store.delete(lruKey);
    }
    this.#store.set(k, value);
  }

  has(pageIndex, scale) {
    return this.#store.has(RenderCache.key(pageIndex, scale));
  }

  delete(pageIndex, scale) {
    const k = RenderCache.key(pageIndex, scale);
    if (this.#store.has(k)) {
      this.#free(this.#store.get(k));
      this.#store.delete(k);
    }
  }

  // Find a cached entry whose scale is within `tolerance` of `targetScale`.
  // Used by the preview to avoid a re-render when the main view already has
  // a close-enough bitmap (e.g. main at 1.5, preview wants 0.78 — skip it;
  // but if main is at 0.80 and preview wants 0.78 we can reuse).
  getApproximate(pageIndex, targetScale, tolerance = 0.1) {
    let best = null;
    let bestDiff = Infinity;
    for (const [k, v] of this.#store) {
      const [pi, sc] = k.split(':');
      if (Number(pi) !== pageIndex) continue;
      const diff = Math.abs(Number(sc) - targetScale);
      if (diff < tolerance && diff < bestDiff) {
        bestDiff = diff;
        best = v;
      }
    }
    return best;
  }

  clear() {
    for (const v of this.#store.values()) this.#free(v);
    this.#store.clear();
  }

  get size() { return this.#store.size; }

  // ─── private ──────────────────────────────────────────────────────────────

  #free(entry) {
    // ImageBitmap must be explicitly closed to release GPU memory.
    entry?.bitmap?.close?.();
  }
}
