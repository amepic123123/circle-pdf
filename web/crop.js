// Turns a drawn loop into a sharp picture of that part of the page.
import { canvasBlob } from "./ui.js";

const LONGEST_SIDE = 1200;

/** Bounding box of PDF points plus 5% padding, in the coordinates of a scale-1 viewport, kept on the page. */
export function cropBox(points, viewport) {
  const seen = points.map(([x, y]) => viewport.convertToViewportPoint(x, y));
  const xs = seen.map((p) => p[0]), ys = seen.map((p) => p[1]);
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const padX = (right - left) * 0.05, padY = (bottom - top) * 0.05;
  const x = Math.max(0, left - padX), y = Math.max(0, top - padY);
  return { x, y, width: Math.min(viewport.width, right + padX) - x, height: Math.min(viewport.height, bottom + padY) - y };
}

/** Renders the region again from the PDF itself, so it is sharp whatever the zoom on screen. */
export async function renderCrop(page, points, rotation) {
  const box = cropBox(points, page.getViewport({ scale: 1, rotation }));
  const scale = LONGEST_SIDE / Math.max(box.width, box.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(box.width * scale));
  canvas.height = Math.max(1, Math.round(box.height * scale));
  const viewport = page.getViewport({ scale, rotation, offsetX: -box.x * scale, offsetY: -box.y * scale });
  await page.render({ canvas, viewport, background: "#ffffff" }).promise;
  const blob = await canvasBlob(canvas, "image/jpeg", 0.92);
  canvas.width = 0; // frees the pixels now instead of at the next garbage collection
  return blob;
}

export async function pageText(page) {
  const { items } = await page.getTextContent();
  return items.map((i) => (i.str || "") + (i.hasEOL ? "\n" : " ")).join("").replace(/ {2,}/g, " ").trim();
}
