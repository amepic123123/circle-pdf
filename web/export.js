// Writes a copy of the PDF with highlights, pen strokes and notes drawn onto its pages.
import { NOTE, pathOf } from "./ink.js";
import { dirOf } from "./ui.js";

let library;
const loadPdfLib = () => library ||= new Promise((resolve, reject) => {
  const script = document.createElement("script");
  script.src = "vendor/pdf-lib/pdf-lib.min.js";
  script.onload = () => resolve(globalThis.PDFLib);
  script.onerror = () => { library = null; reject(new Error("pdf-lib is missing")); };
  document.head.append(script);
});

/** Notes become pictures: the browser joins and orders Arabic letters correctly, PDF fonts would not. */
function noteImage(text) {
  const zoom = 4, { width, size, line, pad } = NOTE;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  const font = `${size * zoom}px ${getComputedStyle(document.body).fontFamily}`;
  const room = (width - 2 * pad) * zoom;
  ctx.font = font;
  const rows = [];
  for (const paragraph of text.split("\n")) {
    const dir = dirOf(paragraph);
    let row = "";
    for (let word of paragraph.split(/(?<=\s)/)) {
      if (ctx.measureText((row + word).trimEnd()).width > room && row) {
        rows.push([row, dir]);
        row = "";
      }
      while (ctx.measureText(word.trimEnd()).width > room) { // one word wider than the note
        let cut = word.length - 1;
        while (cut > 1 && ctx.measureText(word.slice(0, cut)).width > room) cut--;
        rows.push([word.slice(0, cut), dir]);
        word = word.slice(cut);
      }
      row += word;
    }
    rows.push([row, dir]);
  }
  const height = rows.length * size * line + 2 * pad;
  canvas.width = width * zoom;
  canvas.height = Math.ceil(height * zoom);
  ctx.fillStyle = "#fff6c2";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#1c2430";
  ctx.font = font;
  ctx.textBaseline = "middle";
  rows.forEach(([row, dir], i) => {
    ctx.direction = dir;
    ctx.textAlign = dir === "rtl" ? "right" : "left";
    ctx.fillText(row.trimEnd(), dir === "rtl" ? canvas.width - pad * zoom : pad * zoom, (pad + (i + 0.5) * size * line) * zoom);
  });
  return { png: canvas.toDataURL("image/png"), height };
}

export async function exportPdf(bytes, marks) {
  const { PDFDocument, BlendMode, LineCapStyle, degrees, rgb, EncryptedPDFError } = await loadPdfLib();
  let pdf;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (error) {
    if (error instanceof EncryptedPDFError || /encrypted/i.test(error.message)) {
      throw new Error("This PDF is locked by its author, so Circle can't export a copy. Your notes are still saved here.");
    }
    throw new Error("Circle couldn't write a copy of this PDF. Your notes are still saved here.");
  }
  const color = (hex) => rgb(...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255));
  const pages = pdf.getPages();
  for (const mark of marks) {
    const page = pages[mark.page - 1];
    if (mark.type === "rects") {
      for (const [x1, y1, x2, y2] of mark.rects) {
        page.drawRectangle({ x: x1, y: y1, width: x2 - x1, height: y2 - y1, color: color(mark.color), blendMode: BlendMode.Multiply });
      }
    } else if (mark.type === "note") {
      const { png, height } = noteImage(mark.text);
      const angle = page.getRotation().angle, turn = (angle * Math.PI) / 180;
      page.drawImage(await pdf.embedPng(png), {
        // drawImage starts at the bottom-left corner; the note is anchored at its top-left as seen on screen.
        x: mark.x + Math.sin(turn) * height, y: mark.y - Math.cos(turn) * height,
        width: NOTE.width, height, rotate: degrees(angle),
      });
    } else {
      page.drawSvgPath(pathOf(mark.points.map(([x, y]) => [x, -y])), { // SVG paths point down, PDF pages point up
        x: 0, y: 0, borderColor: color(mark.color), borderWidth: mark.width, borderLineCap: LineCapStyle.Round,
        ...(mark.type === "highlight" && { blendMode: BlendMode.Multiply }),
      });
    }
  }
  return new Blob([await pdf.save()], { type: "application/pdf" });
}
