// Entry point — wires all modules together.
//
// Module dependency graph (no circular imports):
//   main.js
//     ├── cache.js        (no deps)
//     ├── preview.js      (cache)
//     ├── links.js        (preview, viewer — passed at runtime)
//     ├── viewer.js       (cache, linkLayer, textRefLayer)
//     ├── textRefs.js     (preview)
//     └── ui.js           (viewer, preview, textRefLayer)
//
// UI is initialised once with a thin "app proxy" object that always
// delegates to the current live viewer/preview.  This avoids having to
// re-run initUI() every time a new PDF is opened.

import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';
import { RenderCache }   from './cache.js';
import { Viewer }        from './viewer.js';
import { Preview }       from './preview.js';
import { LinkLayer }     from './links.js';
import { TextRefLayer }  from './textRefs.js';
import { initUI }        from './ui.js';

// Point PDF.js at the vendored worker.  new URL() resolves relative to this
// module file (src/main.js), so "../vendor/pdfjs/..." is correct.
pdfjsLib.GlobalWorkerOptions.workerSrc =
  new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

// ─── module-level state ─────────────────────────────────────────────────────

const viewerContainer = document.getElementById('viewer-container');
const emptyState      = document.getElementById('empty-state');
const cache = new RenderCache(20);

// Live instances — replaced each time a new document is opened.
let viewer        = null;
let preview       = null;
let textRefLayer  = null;

// ─── proxy objects ──────────────────────────────────────────────────────────
// ui.js keeps a reference to these proxies at init time; properties are
// forwarded to the current live instance so ui.js never needs to be
// re-initialised when a new document is loaded.

const viewerProxy = {
  get cssScale()   { return viewer?.cssScale ?? 1; },
  get pageCount()  { return viewer?.pageCount ?? 0; },
  fitWidth:        ()     => viewer?.fitWidth()  ?? 1,
  fitPage:         ()     => viewer?.fitPage()   ?? 1,
  setScale:        (s)    => viewer?.setScale(s),
  scrollToPage:    (i, b) => viewer?.scrollToPage(i, b),
  onPageChange:    (cb)   => { pageChangeCb = cb; },
};

const previewProxy = {
  hide:          (force) => preview?.hide(force),
  isVisible:     ()      => preview?.isVisible() ?? false,
  startHideTimer:()      => preview?.startHideTimer(),
};

const textRefProxy = {
  get isEnabled()    { return textRefLayer?.isEnabled ?? true; },
  set isEnabled(v)   { if (textRefLayer) textRefLayer.isEnabled = v; },
};

let pageChangeCb = null; // set by ui.js via viewerProxy.onPageChange

// ─── UI init (once) ─────────────────────────────────────────────────────────

const { setDocumentPageCount, applyZoom, setZoomSelectToValue } = initUI({
  viewer:       viewerProxy,
  preview:      previewProxy,
  textRefLayer: textRefProxy,
  onFileLoad:   loadFile,
});

// ─── file loading ───────────────────────────────────────────────────────────

async function loadFile(file) {
  const arrayBuffer = await file.arrayBuffer();
  await openDocument({ data: arrayBuffer, filename: file.name });
  localStorage.setItem('lastFileName', file.name);
}

async function loadUrl(url) {
  await openDocument({ url, filename: url.split('/').pop() });
}

async function openDocument(source) {
  // Tear down previous document.
  preview?.hide(true);
  viewerContainer.innerHTML = '';
  emptyState.hidden = true;

  document.title = source.filename
    ? `${source.filename} — Math Notes`
    : 'Math Notes';

  const loadingTask = pdfjsLib.getDocument(source);

  loadingTask.onPassword = (updatePassword, reason) => {
    const msg = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
      ? 'Incorrect password. Try again:'
      : 'This PDF is password-protected. Enter password:';
    const pwd = prompt(msg);
    if (pwd !== null) updatePassword(pwd);
  };

  let pdfDoc;
  try {
    pdfDoc = await loadingTask.promise;
  } catch (err) {
    alert(`Could not open PDF: ${err.message}`);
    emptyState.hidden = false;
    return;
  }

  // Instantiate modules for this document.
  const newViewer      = new Viewer(viewerContainer, pdfDoc, cache);
  const newPreview     = new Preview(pdfDoc, cache, newViewer);
  const newLinkLayer   = new LinkLayer(pdfDoc, newPreview, newViewer);
  const newTextRef     = new TextRefLayer(pdfDoc, newPreview);

  newViewer.setLinkLayer(newLinkLayer);
  newViewer.setTextRefLayer(newTextRef);

  // Swap live instances (proxies delegate to these automatically).
  viewer       = newViewer;
  preview      = newPreview;
  textRefLayer = newTextRef;

  setDocumentPageCount(pdfDoc.numPages);

  // Combined page-change handler: update UI + persist position.
  viewer.onPageChange(pi => {
    pageChangeCb?.(pi);
    localStorage.setItem('lastPage', pi + 1);
  });

  await viewer.init();

  // Default to Fit Width after init (container now has a real width).
  const fw = viewer.fitWidth();
  document.getElementById('zoom-select').value = 'fit-width';
  await viewer.setScale(fw);

  // Build the text-ref label index in the background.
  newTextRef.buildIndex();

  // Restore scroll position from the previous session.
  const savedFile = localStorage.getItem('lastFileName');
  const savedPage = Number(localStorage.getItem('lastPage') ?? 1);
  if (savedFile && source.filename === savedFile && savedPage > 1) {
    // Small delay so placeholder heights are in the DOM before we scroll.
    setTimeout(() => viewer?.scrollToPage(savedPage - 1, false), 100);
  }
}

// ─── ?file= query parameter ─────────────────────────────────────────────────

(async () => {
  const params    = new URLSearchParams(location.search);
  const fileParam = params.get('file');

  if (fileParam) {
    try {
      const url = new URL(fileParam, location.href);
      if (url.origin === location.origin) {
        await loadUrl(url.href);
        return;
      }
      console.warn('?file= must be same-origin, ignoring.');
    } catch {
      console.warn('?file= is not a valid URL, ignoring.');
    }
  }

  // No file loaded — show empty state with last-file hint.
  emptyState.hidden = false;
  const lastName = localStorage.getItem('lastFileName');
  const hint = document.getElementById('drop-hint');
  if (hint && lastName) {
    hint.textContent = `Last opened: "${lastName}". Drop or open a PDF to continue.`;
  }
})();
