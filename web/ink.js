// Drawing tools and page annotations. All positions are stored in PDF points, so zoom and rotation never matter.
import * as db from "./db.js";
import { $, dirOf, el, icon, toast } from "./ui.js";
import { bus, container, enablePinch, viewer } from "./reader.js";

export const NOTE = { width: 170, size: 11, line: 1.45, pad: 7 }; // points, shared with the PDF export
export const HIGHLIGHT_WIDTH = 13, PEN_WIDTH = 1.8;
const COLORS = {
  pen: ["#1f3fbf", "#c8322b", "#1d7a4c", "#1c2430"],
  highlighter: ["#ffe14d", "#9be98f", "#ffb3cf", "#9fd8ff"],
};
const SVG = "http://www.w3.org/2000/svg";

let doc = "";
let marks = new Map();
let undo = [], redo = [];
let stroke = null; // the one being drawn now
export let tool = ""; // "", circle, highlighter, pen, eraser, note
const chosen = { pen: COLORS.pen[0], highlighter: COLORS.highlighter[0] };
let onCircle = () => {};
let decorate = () => {};
export const setHooks = (hooks) => ({ onCircle, decorate } = hooks);

// ---------------------------------------------------------------- data

export async function loadMarks(docId) {
  doc = docId;
  undo = [];
  redo = [];
  marks = new Map((docId ? await db.ofDoc("marks", docId) : []).map((m) => [m.id, m]));
  refreshButtons();
}

export const allMarks = () => [...marks.values()].sort((a, b) => a.at - b.at);

function apply(add, remove) {
  for (const m of remove) marks.delete(m.id);
  for (const m of add) marks.set(m.id, m);
  for (const page of new Set([...add, ...remove].map((m) => m.page))) drawPage(page);
  refreshButtons();
  db.change("marks", add, remove).catch(() => {}); // the failure is shown by the save-failed handler
}

function commit(add, remove = []) {
  undo.push({ add, remove });
  redo = [];
  apply(add, remove);
}

export function undoLast() {
  const step = undo.pop();
  if (!step) return;
  redo.push(step);
  apply(step.remove, step.add);
}

export function redoLast() {
  const step = redo.pop();
  if (!step) return;
  undo.push(step);
  apply(step.add, step.remove);
}

function refreshButtons() {
  $("#undo").disabled = !undo.length;
  $("#redo").disabled = !redo.length;
}

const newMark = (page, fields) => ({ id: crypto.randomUUID(), doc, page, at: Date.now(), ...fields });

// ---------------------------------------------------------------- geometry

/** Smooth SVG path through [[x, y], ...]. */
export function pathOf(points) {
  const f = (n) => n.toFixed(2);
  let [[x, y]] = points;
  let d = `M${f(x)} ${f(y)}`;
  if (points.length === 1) return `${d}L${f(x + 0.01)} ${f(y)}`;
  for (const [nx, ny] of points.slice(1)) {
    d += `Q${f(x)} ${f(y)} ${f((x + nx) / 2)} ${f((y + ny) / 2)}`;
    [x, y] = [nx, ny];
  }
  return `${d}L${f(x)} ${f(y)}`;
}

/** Screen position to PDF points on a page, correct at any zoom, scroll and rotation. */
export function toPdf(pageView, clientX, clientY) {
  const box = pageView.div.getBoundingClientRect(), { viewport } = pageView;
  const x = Math.min(1, Math.max(0, (clientX - box.left) / box.width)) * viewport.width;
  const y = Math.min(1, Math.max(0, (clientY - box.top) / box.height)) * viewport.height;
  return viewport.convertToPdfPoint(x, y);
}

function nearSegment([px, py], [ax, ay], [bx, by], radius) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy) <= radius;
}

export function hits(mark, point, radius) {
  if (mark.type === "rects") {
    return mark.rects.some(([x1, y1, x2, y2]) => point[0] >= x1 && point[0] <= x2 && point[1] >= y1 && point[1] <= y2);
  }
  if (mark.type === "note") return false; // notes are deleted from their own dialog
  const reach = radius + mark.width / 2;
  return mark.points.some((p, i) => nearSegment(point, mark.points[Math.max(0, i - 1)], p, reach));
}

// ---------------------------------------------------------------- page layers

const svgEl = (tag, props) => {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(props)) node.setAttribute(k, v);
  return node;
};

function layers(pageView) {
  const { div, viewport } = pageView;
  let ink = $(":scope > .ink", div);
  if (!ink) {
    ink = el("div", { class: "ink" });
    ink.append(svgEl("svg", { class: "strokes" }));
  }
  const glow = $(":scope > .glow", div) || svgEl("svg", { class: "glow" });
  div.append(glow, ink); // keep them above layers that PDF.js adds later
  const flat = viewport.clone({ scale: 1 });
  for (const svg of [glow, $("svg", ink)]) {
    svg.setAttribute("viewBox", `0 0 ${flat.width} ${flat.height}`);
    if (!svg.firstChild) svg.append(svgEl("g", {}));
    svg.firstChild.setAttribute("transform", `matrix(${flat.transform.join(" ")})`);
  }
  return { glow: glow.firstChild, ink, strokes: $("svg", ink).firstChild };
}

const strokeEl = ({ points, color, width }) => svgEl("path", { d: pathOf(points), stroke: color, "stroke-width": width });

/** Positions a child of the ink layer at a PDF point. */
export function place(node, pageView, x, y) {
  const [vx, vy] = pageView.viewport.convertToViewportPoint(x, y);
  node.style.left = `${(vx / pageView.viewport.width) * 100}%`;
  node.style.top = `${(vy / pageView.viewport.height) * 100}%`;
}

export function drawPage(number) {
  const pageView = viewer.getPageView(number - 1);
  if (!pageView?.div.querySelector(".canvasWrapper")) return; // off screen, drawn when PDF.js renders it
  const { glow, ink, strokes } = layers(pageView);
  glow.replaceChildren();
  strokes.replaceChildren();
  ink.querySelectorAll(":scope > :not(svg)").forEach((n) => n.remove());
  for (const mark of allMarks()) {
    if (mark.page !== number) continue;
    if (mark.type === "pen") strokes.append(strokeEl(mark));
    if (mark.type === "highlight") glow.append(strokeEl(mark));
    if (mark.type === "rects") {
      for (const [x1, y1, x2, y2] of mark.rects) glow.append(svgEl("rect", { x: x1, y: y1, width: x2 - x1, height: y2 - y1, fill: mark.color }));
    }
    if (mark.type === "note") {
      const note = el("button", { class: "note", "aria-label": "Edit note", onclick: () => editNote(mark) },
        ...mark.text.split("\n").map((line) => el("p", { dir: dirOf(line) }, line || "\u00a0")));
      place(note, pageView, mark.x, mark.y);
      ink.append(note);
    }
  }
  decorate(number, pageView, ink, strokes, svgEl);
  if (stroke?.live && stroke.page === number) (stroke.tool === "highlighter" ? glow : strokes).append(stroke.live);
}

for (const event of ["pagerender", "pagerendered"]) bus.on(event, ({ pageNumber }) => drawPage(pageNumber));

// ---------------------------------------------------------------- tools

export function setTool(name) {
  tool = tool === name ? "" : name;
  cancelStroke();
  container.classList.toggle("drawing", !!tool);
  container.dataset.tool = tool;
  if (tool) getSelection().removeAllRanges();
  for (const button of document.querySelectorAll("#rail [data-tool]")) {
    button.setAttribute("aria-pressed", String(button.dataset.tool === tool));
  }
  const colors = COLORS[tool] || [];
  $("#colors").replaceChildren(...colors.map((color, i) => el("button", {
    class: "swatch", style: `--c:${color}`, "aria-label": `Color ${i + 1}`, "aria-pressed": String(chosen[tool] === color),
    onclick: (e) => {
      chosen[tool] = color;
      for (const b of $("#colors").children) b.setAttribute("aria-pressed", String(b === e.currentTarget));
    },
  })));
}

let lastPen = -Infinity;
enablePinch(() => stroke?.type === "pen");

/** "pen": only the stylus uses the tools and fingers scroll. "both": fingers draw too. */
export function setDraw(mode) {
  if (mode) localStorage.draw = mode;
  container.classList.toggle("fingers-scroll", localStorage.draw === "pen");
}
setDraw();

// Chrome scrolls with a stylus just like with a finger. pointerdown comes before touchstart, so by now
// we know whether this touch is the stylus drawing, and can stop only that one from scrolling.
for (const type of ["touchstart", "touchmove"]) {
  container.addEventListener(type, (e) => { if (stroke?.type === "pen" && e.cancelable) e.preventDefault(); }, { passive: false });
}

function cancelStroke() {
  if (!stroke) return;
  stroke.live?.remove();
  if (stroke.erased?.length) for (const m of stroke.erased) marks.set(m.id, m);
  const { page } = stroke;
  stroke = null;
  drawPage(page);
}

container.addEventListener("pointerdown", (e) => {
  if (!tool || e.button > 0) return;
  const button = e.target.closest(".note, .marker");
  if (button && tool === "note") return;
  if (e.pointerType === "pen" && !localStorage.draw) {
    setDraw("pen");
    toast("Pen found. Now only the pen draws, and your fingers scroll. You can change this in Settings.", 8000);
  }
  if (e.pointerType === "touch") {
    if (localStorage.draw === "pen") return; // the browser scrolls, or clicks a note or marker
    // A palm resting near the stylus must not draw.
    if (stroke?.type === "pen" || e.timeStamp - lastPen < 700) return;
    if (stroke) return cancelStroke(); // second finger: this is a scroll or zoom, not a drawing
  } else if (stroke) cancelStroke(); // the palm landed first, the stylus wins
  const div = e.target.closest(".page");
  if (!div) return;
  const pageView = viewer.getPageView(Number(div.dataset.pageNumber) - 1);
  if (!pageView.pdfPage) return;
  const point = toPdf(pageView, e.clientX, e.clientY);
  const page = pageView.id;
  if (tool === "note") {
    e.preventDefault();
    return addNote(pageView, point);
  }
  stroke = { id: e.pointerId, type: e.pointerType, tool, page, pageView, button, points: [point], screen: [[e.clientX, e.clientY]] };
  if (tool === "eraser") {
    stroke.erased = [];
    erase(point);
  } else {
    const look = tool === "circle" ? { color: "var(--ink-blue)", width: 2.5 / pageView.scale }
      : tool === "pen" ? { color: chosen.pen, width: PEN_WIDTH } : { color: chosen.highlighter, width: HIGHLIGHT_WIDTH };
    Object.assign(stroke, look);
    const { glow, strokes } = layers(pageView);
    stroke.live = strokeEl(stroke);
    (tool === "highlighter" ? glow : strokes).append(stroke.live);
  }
  container.setPointerCapture(e.pointerId);
});

container.addEventListener("pointermove", (e) => {
  if (e.pointerId !== stroke?.id) return;
  if (e.pointerType === "pen") lastPen = e.timeStamp;
  const events = e.getCoalescedEvents?.() || [];
  for (const { clientX, clientY } of events.length ? events : [e]) {
    const [lx, ly] = stroke.screen.at(-1);
    if (Math.hypot(clientX - lx, clientY - ly) < 1.5) continue;
    const point = toPdf(stroke.pageView, clientX, clientY);
    if (stroke.tool === "eraser") erase(point, stroke.points.at(-1));
    stroke.points.push(point);
    stroke.screen.push([clientX, clientY]);
  }
  stroke.live?.setAttribute("d", pathOf(stroke.points));
});

container.addEventListener("pointercancel", (e) => { if (e.pointerId === stroke?.id) cancelStroke(); });

container.addEventListener("pointerup", (e) => {
  if (e.pointerId !== stroke?.id) return;
  if (e.pointerType === "pen") lastPen = e.timeStamp;
  const done = stroke;
  stroke = null;
  const xs = done.screen.map((p) => p[0]), ys = done.screen.map((p) => p[1]);
  const width = Math.max(...xs) - Math.min(...xs), height = Math.max(...ys) - Math.min(...ys);
  done.live?.remove();
  if (done.button && Math.max(width, height) < 8) return done.button.click(); // a tap on a note or marker opens it
  if (done.tool === "eraser") {
    if (done.erased.length) commit([], done.erased);
  } else if (done.tool === "circle") {
    if (width < 16 || height < 16) toast("Draw a loop around the part you want explained.");
    else onCircle(done.pageView, done.points);
  } else {
    let { points } = done;
    if (done.tool === "highlighter" && width > 40 && height < 14) points = level(done);
    commit([newMark(done.page, { type: done.tool === "pen" ? "pen" : "highlight", points, color: done.color, width: done.width })]);
  }
});

/** A nearly flat highlighter stroke becomes a straight line along the text. */
function level({ pageView, screen }) {
  const y = screen.reduce((sum, p) => sum + p[1], 0) / screen.length;
  const xs = screen.map((p) => p[0]);
  return [toPdf(pageView, Math.min(...xs), y), toPdf(pageView, Math.max(...xs), y)];
}

function erase(point, from = point) {
  const radius = 9 / stroke.pageView.viewport.scale;
  const steps = Math.ceil(Math.hypot(point[0] - from[0], point[1] - from[1]) / radius) || 1;
  let changed = false;
  for (let i = 1; i <= steps; i++) {
    const p = [from[0] + ((point[0] - from[0]) * i) / steps, from[1] + ((point[1] - from[1]) * i) / steps];
    for (const mark of marks.values()) {
      if (mark.page !== stroke.page || !hits(mark, p, radius)) continue;
      marks.delete(mark.id);
      stroke.erased.push(mark);
      changed = true;
    }
  }
  if (changed) drawPage(stroke.page);
}

// ---------------------------------------------------------------- notes

function openNote(text, isNew) {
  const dialog = $("#noteDialog"), box = $("#noteText");
  box.value = text;
  $("#noteDelete").hidden = isNew;
  dialog.returnValue = "";
  dialog.showModal();
  box.focus();
  return new Promise((resolve) => {
    dialog.onclose = () => resolve({ action: dialog.returnValue, text: box.value.trim() });
  });
}

async function addNote(pageView, point) {
  const { action, text } = await openNote("", true);
  if (action !== "save" || !text) return;
  // Keep the whole width of the note on the page.
  const flat = pageView.viewport.clone({ scale: 1 });
  const unit = flat.userUnit;
  let [x, y] = flat.convertToViewportPoint(...point);
  x = Math.max(0, Math.min(x, flat.width - NOTE.width * unit));
  y = Math.max(0, Math.min(y, flat.height - 30 * unit));
  const [px, py] = flat.convertToPdfPoint(x, y);
  commit([newMark(pageView.id, { type: "note", x: px, y: py, text })]);
}

async function editNote(mark) {
  const { action, text } = await openNote(mark.text, false);
  if (action === "delete" || (action === "save" && !text)) commit([], [mark]);
  else if (action === "save" && text !== mark.text) commit([{ ...mark, id: crypto.randomUUID(), text }], [mark]);
}

// ---------------------------------------------------------------- highlight selected text

let selected = null;

function selectionRects() {
  const selection = getSelection();
  if (!selection.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  const pages = new Map();
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  let node = range.commonAncestorContainer.nodeType === 3 ? range.commonAncestorContainer : walker.nextNode();
  for (; node; node = walker.nextNode()) {
    if (!range.intersectsNode(node) || !node.parentElement.closest(".textLayer")) continue;
    const part = document.createRange();
    part.setStart(node, node === range.startContainer ? range.startOffset : 0);
    part.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
    const number = Number(node.parentElement.closest(".page").dataset.pageNumber);
    for (const r of part.getClientRects()) {
      if (r.width < 1) continue;
      const rects = pages.get(number) || pages.set(number, []).get(number);
      const last = rects.at(-1);
      const sameLine = last && Math.min(last.bottom, r.bottom) - Math.max(last.top, r.top) > Math.min(last.height, r.height) * 0.6
        && r.left - last.right < r.height && last.left - r.right < r.height;
      if (sameLine) rects[rects.length - 1] = union(last, r);
      else rects.push(r);
    }
  }
  return pages.size ? pages : null;
}

function union(a, b) {
  const left = Math.min(a.left, b.left), top = Math.min(a.top, b.top);
  return new DOMRect(left, top, Math.max(a.right, b.right) - left, Math.max(a.bottom, b.bottom) - top);
}

document.addEventListener("selectionchange", () => {
  selected = tool ? null : selectionRects();
  $("#highlightSelection").hidden = !selected;
});

$("#highlightSelection").append(icon("highlighter"), "Highlight");
$("#highlightSelection").addEventListener("pointerdown", (e) => e.preventDefault()); // keeps the selection
$("#highlightSelection").addEventListener("click", () => {
  const pages = selectionRects() || selected;
  if (!pages) return;
  commit([...pages].map(([number, rects]) => {
    const pageView = viewer.getPageView(number - 1);
    return newMark(number, {
      type: "rects", color: chosen.highlighter,
      rects: rects.map((r) => {
        const [ax, ay] = toPdf(pageView, r.left, r.top), [bx, by] = toPdf(pageView, r.right, r.bottom);
        return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
      }),
    });
  }));
  getSelection().removeAllRanges();
});
