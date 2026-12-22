// The PDF viewer: PDF.js components plus zoom, thumbnails, outline, search and memory limits.
import * as pdfjsLib from "./vendor/pdfjs/pdf.min.mjs";
import { $, el, toast } from "./ui.js";

globalThis.pdfjsLib = pdfjsLib; // pdf_viewer.mjs reads it from here
const { EventBus, PDFFindController, PDFLinkService, PDFViewer, LinkTarget, RenderingStates } =
  await import("./vendor/pdfjs/pdf_viewer.mjs");

const ASSETS = new URL("./vendor/pdfjs/", import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = ASSETS + "pdf.worker.min.mjs";

export const container = $("#viewerContainer");
// After a link is followed, PDF.js waits for this event to move keyboard focus onto the page. That can come
// much later and would close the on-screen keyboard while the student is typing. Nothing else uses it.
class Bus extends EventBus {
  on(name, ...rest) { if (name !== "textlayerrendered") super.on(name, ...rest); }
}
export const bus = new Bus();
const links = new PDFLinkService({ eventBus: bus, externalLinkTarget: LinkTarget.BLANK, ignoreDestinationZoom: true });
const finder = new PDFFindController({ eventBus: bus, linkService: links });
export const viewer = new PDFViewer({
  container,
  eventBus: bus,
  linkService: links,
  findController: finder,
  annotationMode: pdfjsLib.AnnotationMode.ENABLE,
  annotationEditorMode: pdfjsLib.AnnotationEditorType.DISABLE,
  removePageBorders: true,
  maxCanvasPixels: 5 * 1024 * 1024, // about 20 MB a page; PDF.js sharpens the visible part separately
});
links.setViewer(viewer);

const NEAR = 3; // pages kept rendered on each side of the current one
export const MIN_ZOOM = 0.25, MAX_ZOOM = 8;
let task = null;
let start = null;

/** Opens PDF bytes. `askPassword(wrong)` resolves to a string, or null to give up. */
export async function openPdf(data, view, askPassword) {
  await closePdf();
  const mine = task = pdfjsLib.getDocument({
    data,
    cMapUrl: ASSETS + "cmaps/",
    standardFontDataUrl: ASSETS + "standard_fonts/",
    wasmUrl: ASSETS + "wasm/",
    iccUrl: ASSETS + "iccs/",
  });
  mine.onPassword = async (submit, reason) => {
    const password = await askPassword(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD);
    submit(password ?? new Error("cancelled"));
  };
  const pdf = await mine.promise;
  if (task !== mine) return null; // another file was opened meanwhile
  start = view;
  viewer.setDocument(pdf);
  links.setDocument(pdf);
  await viewer.firstPagePromise;
  buildThumbs(pdf);
  buildOutline(pdf);
  return pdf;
}

export async function closePdf() {
  const old = task;
  task = null;
  if (!old) return;
  thumbs?.disconnect();
  $("#thumbs").replaceChildren();
  $("#outline").replaceChildren();
  viewer.setDocument(null);
  links.setDocument(null);
  finder.setDocument(null);
  await old.destroy();
}

bus.on("pagesinit", () => {
  viewer.pagesRotation = start?.rotation || 0;
  viewer.currentScaleValue = start?.scale || "page-width";
  if (start?.page) {
    viewer.scrollPageIntoView({
      pageNumber: Math.min(start.page, viewer.pagesCount),
      destArray: [null, { name: "XYZ" }, start.left ?? null, start.top ?? null, null],
      allowNegativeOffset: true,
    });
  }
});

// ---------------------------------------------------------------- memory

let trimTimer;
bus.on("updateviewarea", () => {
  clearTimeout(trimTimer);
  trimTimer = setTimeout(trimPages, 400);
});

function trimPages() {
  const box = container.getBoundingClientRect();
  for (const page of viewer.getCachedPageViews()) {
    const rect = page.div.getBoundingClientRect();
    const onScreen = rect.bottom > box.top && rect.top < box.bottom;
    if (!onScreen && Math.abs(page.id - viewer.currentPageNumber) > NEAR && page.renderingState === RenderingStates.FINISHED) {
      page.destroy(); // frees its canvas; PDF.js draws it again when it comes near
    }
  }
}

// ---------------------------------------------------------------- zoom

export function zoomBy(factor, x = container.clientWidth / 2, y = container.clientHeight / 2, pan = null, delay = 300) {
  const now = viewer.currentScale;
  const target = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, now * factor));
  viewer.update(); // after a pan, PDF.js would otherwise zoom from an outdated position and the page would jump
  viewer.updateScale({ scaleFactor: target / now, origin: [x, y], pan, drawingDelay: delay });
}

export const fitWidth = () => { viewer.currentScaleValue = "page-width"; };

let lastWidth = 0;
/** Fits the page again when its area changes, unless the student zoomed in past the edges. */
export function refit() {
  const width = container.clientWidth;
  if (!viewer.pdfDocument || width === lastWidth || container.classList.contains("resizing")) return;
  const page = viewer.getPageView(viewer.currentPageNumber - 1)?.div.offsetWidth;
  const wasWhole = page <= lastWidth;
  lastWidth = width;
  if (viewer.currentScaleValue === "page-width" || (wasWhole && page > width)) fitWidth();
}
new ResizeObserver(refit).observe(container);

/** Two fingers scroll and zoom in every mode. `blocked()` is true while a stylus is drawing. */
export function enablePinch(blocked) {
  let pinch = null, latest = null, frame = 0;
  const read = ({ touches: [a, b] }) => {
    const box = container.getBoundingClientRect();
    return {
      gap: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
      x: (a.clientX + b.clientX) / 2 - box.left,
      y: (a.clientY + b.clientY) / 2 - box.top,
    };
  };
  const follow = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!pinch) return;
    const { gap, x, y, ours } = latest;
    if (!pinch.zooming && Math.abs(gap / pinch.gap - 1) > 0.06) {
      pinch.zooming = true; // small wobble while scrolling must not zoom
      pinch.gap = gap;
    }
    const factor = pinch.zooming ? (pinch.scale * gap) / pinch.gap / viewer.currentScale : 1;
    zoomBy(factor, x, y, ours ? [x - pinch.x, y - pinch.y] : null);
    pinch.x = x;
    pinch.y = y;
  };
  const move = (e) => {
    if (!pinch || e.touches.length !== 2) return;
    const ours = e.cancelable; // false when the browser is already scrolling by itself
    if (ours) e.preventDefault();
    latest = { ...read(e), ours };
    frame ||= requestAnimationFrame(follow);
  };
  const end = () => {
    if (frame) follow(); // apply the last movement before the fingers left
    pinch = null;
  };
  container.addEventListener("touchstart", (e) => {
    pinch = null;
    if (e.touches.length !== 2 || blocked()) return;
    if (e.cancelable) e.preventDefault();
    pinch = { ...read(e), scale: viewer.currentScale, zooming: false };
    // Touch events go to the element first touched. PDF.js may replace it while redrawing, and then
    // they no longer reach the container, so listen on the elements themselves.
    for (const { target } of e.touches) {
      target.addEventListener("touchmove", move, { passive: false });
      for (const type of ["touchend", "touchcancel"]) target.addEventListener(type, end);
    }
  }, { passive: false });
  container.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const box = container.getBoundingClientRect();
    zoomBy(Math.exp(-e.deltaY / 300), e.clientX - box.left, e.clientY - box.top);
  }, { passive: false });
}

// ---------------------------------------------------------------- thumbnails and outline

let thumbs = null;

function buildThumbs(pdf) {
  const box = $("#thumbs");
  const { width, height } = viewer.getPageView(0).viewport;
  let queue = Promise.resolve();
  thumbs = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      target.wanted = isIntersecting;
      if (!isIntersecting) $("canvas", target).width = 0; // frees the pixels
      else queue = queue.then(() => drawThumb(pdf, target)).catch(() => {}); // a broken page keeps an empty thumbnail
    }
  }, { root: box, rootMargin: "300px" });
  box.replaceChildren();
  for (let n = 1; n <= pdf.numPages; n++) {
    const item = el("button", { class: "thumb", "aria-label": `Page ${n}`, onclick: () => goTo(n) },
      el("canvas", { style: `aspect-ratio:${width}/${height}` }), el("span", {}, String(n)));
    item.page = n;
    box.append(item);
    thumbs.observe(item);
  }
  markThumb();
}

async function drawThumb(pdf, item) {
  if (!item.wanted || task?.docId !== pdf.loadingTask.docId) return;
  const page = await pdf.getPage(item.page);
  const rotation = (page.rotate + viewer.pagesRotation) % 360;
  const base = page.getViewport({ scale: 1, rotation });
  const canvas = $("canvas", item);
  canvas.style.aspectRatio = `${base.width}/${base.height}`;
  const viewport = page.getViewport({ scale: 220 / base.width, rotation });
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  await page.render({ canvas, viewport }).promise;
  bus.dispatch("thumbnailrendered", { source: item, pageNumber: item.page, pdfPage: page }); // lets PDF.js free page data
}

function markThumb() {
  $("#thumbs [aria-current]")?.removeAttribute("aria-current");
  const item = $("#thumbs").children[viewer.currentPageNumber - 1];
  if (!item) return;
  item.setAttribute("aria-current", "page");
  if (item.offsetParent) item.scrollIntoView({ block: "nearest" });
}
bus.on("pagechanging", markThumb);
export { markThumb };

bus.on("rotationchanging", () => {
  if (!thumbs) return;
  thumbs.disconnect();
  if (viewer.pdfDocument && $("#thumbs").children.length) buildThumbs(viewer.pdfDocument);
});

async function buildOutline(pdf) {
  const box = $("#outline");
  const outline = await pdf.getOutline().catch(() => null);
  if (viewer.pdfDocument !== pdf) return;
  if (!outline?.length) {
    box.replaceChildren(el("p", { class: "empty" }, "This PDF has no table of contents."));
    return;
  }
  const list = (items) => el("ul", {}, ...items.map((item) => {
    const go = item.url
      ? el("a", { class: "row", href: item.url, target: "_blank", rel: "noopener noreferrer", dir: "auto" }, item.title)
      : el("button", { class: "row", dir: "auto", onclick: () => links.goToDestination(item.dest) }, item.title);
    return el("li", {}, go, ...(item.items?.length ? [list(item.items)] : []));
  }));
  box.replaceChildren(list(outline));
}

export function goTo(n) {
  if (n >= 1 && n <= viewer.pagesCount) viewer.scrollPageIntoView({ pageNumber: n });
  else toast(`This PDF has pages 1 to ${viewer.pagesCount}.`);
}

// ---------------------------------------------------------------- search

export function find(query, type = "", previous = false) {
  bus.dispatch("find", {
    source: window, type, query, findPrevious: previous,
    caseSensitive: false, entireWord: false, highlightAll: true, matchDiacritics: false,
  });
}
export const closeFind = () => bus.dispatch("findbarclose", { source: window });
