// Toolbar, file picker, keyboard shortcuts, page indicator.
//
// ui.js owns all DOM interaction that isn't directly part of rendering.
// It receives the viewer instance and communicates back through it.

const ZOOM_OPTIONS = [
  { label: '50%',       value: 0.50 },
  { label: '75%',       value: 0.75 },
  { label: '100%',      value: 1.00 },
  { label: '125%',      value: 1.25 },
  { label: '150%',      value: 1.50 },
  { label: '200%',      value: 2.00 },
  { label: 'Fit Width', value: 'fit-width' },
  { label: 'Fit Page',  value: 'fit-page'  },
];

export function initUI({ viewer, preview, textRefLayer, onFileLoad }) {
  const fileInput     = document.getElementById('file-input');
  const btnOpen       = document.getElementById('btn-open');
  const btnPrev       = document.getElementById('btn-prev');
  const btnNext       = document.getElementById('btn-next');
  const btnTheme      = document.getElementById('btn-theme');
  const btnTextRefs   = document.getElementById('btn-textrefs');
  const pageInput     = document.getElementById('page-input');
  const pageTotal     = document.getElementById('page-total');
  const zoomSelect    = document.getElementById('zoom-select');
  const dropOverlay   = document.getElementById('drop-overlay');
  const viewerContainer = document.getElementById('viewer-container');

  // ─── zoom select ────────────────────────────────────────────────────────

  for (const opt of ZOOM_OPTIONS) {
    const el = document.createElement('option');
    el.value = opt.value;
    el.textContent = opt.label;
    if (opt.label === 'Fit Width') el.selected = true;
    zoomSelect.appendChild(el);
  }

  zoomSelect.addEventListener('change', () => applyZoom(zoomSelect.value));

  function applyZoom(value) {
    let scale;
    if (value === 'fit-width') {
      scale = viewer.fitWidth();
    } else if (value === 'fit-page') {
      scale = viewer.fitPage();
    } else {
      scale = Number(value);
    }
    viewer.setScale(scale);
  }

  function stepZoom(direction) {
    const numeric = ZOOM_OPTIONS.filter(o => typeof o.value === 'number');
    const cur = viewer.cssScale;
    // Find the next numeric zoom level in the given direction.
    const candidates = numeric
      .map(o => o.value)
      .filter(v => direction > 0 ? v > cur + 0.01 : v < cur - 0.01);
    if (candidates.length === 0) return;
    const next = direction > 0
      ? Math.min(...candidates)
      : Math.max(...candidates);
    setZoomSelectToValue(next);
    viewer.setScale(next);
  }

  function setZoomSelectToValue(scale) {
    // Find the closest numeric option.  If it matches within 1%, select it;
    // otherwise leave the select unchanged (it might already be on 'fit-width').
    let best = null, bestDiff = Infinity;
    for (const opt of ZOOM_OPTIONS) {
      if (typeof opt.value !== 'number') continue;
      const diff = Math.abs(opt.value - scale);
      if (diff < bestDiff) { bestDiff = diff; best = opt; }
    }
    if (best && bestDiff < 0.01) zoomSelect.value = best.value;
  }

  // ─── file picker ────────────────────────────────────────────────────────

  btnOpen.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files[0]) onFileLoad(fileInput.files[0]);
  });

  // ─── drag and drop ──────────────────────────────────────────────────────

  // Show overlay on dragenter and hide on dragleave/drop.
  let dragDepth = 0;
  document.addEventListener('dragenter', e => {
    e.preventDefault();
    if (++dragDepth === 1) dropOverlay.hidden = false;
  });
  document.addEventListener('dragleave', () => {
    if (--dragDepth === 0) dropOverlay.hidden = true;
  });
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', e => {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    const file = e.dataTransfer?.files?.[0];
    if (file?.type === 'application/pdf') onFileLoad(file);
  });

  // ─── page navigation ────────────────────────────────────────────────────

  function goToPage(n) {
    const pi = Math.max(0, Math.min(n - 1, viewer.pageCount - 1));
    viewer.scrollToPage(pi);
    updatePageIndicator(pi);
  }

  viewer.onPageChange(pi => updatePageIndicator(pi));

  function updatePageIndicator(pageIndex) {
    pageInput.value = pageIndex + 1;
  }

  function setDocumentPageCount(n) {
    pageTotal.textContent = `/ ${n}`;
    pageInput.max = n;
  }

  btnPrev.addEventListener('click', () => {
    goToPage(Number(pageInput.value) - 1);
  });
  btnNext.addEventListener('click', () => {
    goToPage(Number(pageInput.value) + 1);
  });

  pageInput.addEventListener('change', () => goToPage(Number(pageInput.value)));
  pageInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { goToPage(Number(pageInput.value)); pageInput.blur(); }
  });

  // ─── theme toggle ───────────────────────────────────────────────────────

  const root = document.documentElement;
  const savedTheme = localStorage.getItem('theme') ?? 'dark';
  root.dataset.theme = savedTheme;
  btnTheme.textContent = savedTheme === 'dark' ? '☀' : '☾';

  btnTheme.addEventListener('click', () => {
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    localStorage.setItem('theme', next);
    btnTheme.textContent = next === 'dark' ? '☀' : '☾';
  });

  // ─── Phase 2 toggle ─────────────────────────────────────────────────────

  let textRefsEnabled = true;
  btnTextRefs.classList.toggle('active', textRefsEnabled);

  btnTextRefs.addEventListener('click', () => {
    textRefsEnabled = !textRefsEnabled;
    if (textRefLayer) textRefLayer.isEnabled = textRefsEnabled;
    btnTextRefs.classList.toggle('active', textRefsEnabled);
    btnTextRefs.title = textRefsEnabled
      ? 'Disable text reference detection'
      : 'Enable text reference detection';
  });

  // ─── keyboard shortcuts ─────────────────────────────────────────────────

  document.addEventListener('keydown', e => {
    // Don't steal keys when the user is typing into the page-input box.
    if (e.target === pageInput) return;

    const ctrl = e.ctrlKey || e.metaKey;

    switch (e.key) {
      case 'PageDown':
      case ' ':
        if (!ctrl) { e.preventDefault(); goToPage(Number(pageInput.value) + 1); }
        break;
      case 'PageUp':
        if (!ctrl) { e.preventDefault(); goToPage(Number(pageInput.value) - 1); }
        break;
      case ' ':
        if (e.shiftKey) { e.preventDefault(); goToPage(Number(pageInput.value) - 1); }
        break;
      case 'Home':
        e.preventDefault(); goToPage(1);
        break;
      case 'End':
        e.preventDefault(); goToPage(viewer.pageCount);
        break;
      case '=':
      case '+':
        if (ctrl) { e.preventDefault(); stepZoom(+1); }
        break;
      case '-':
        if (ctrl) { e.preventDefault(); stepZoom(-1); }
        break;
      case '0':
        if (ctrl) { e.preventDefault(); setZoomSelectToValue(1.0); viewer.setScale(1.0); }
        break;
      case '/':
        e.preventDefault(); pageInput.focus(); pageInput.select();
        break;
      case 'Escape':
        preview?.hide(true);
        break;
    }
  });

  // Close popover when the user starts scrolling (they have moved on).
  viewerContainer.addEventListener('scroll', () => {
    if (preview && !preview.isVisible()) return;
    // Only close non-pinned popovers.  Pinned ones stay until the X is clicked.
    preview?.startHideTimer();
  }, { passive: true });

  // ─── returned helpers ───────────────────────────────────────────────────

  return { setDocumentPageCount, applyZoom, setZoomSelectToValue };
}
