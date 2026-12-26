// Browser tests. Needs playwright-core and Chromium (development only, not for the tablet):
//   NODE_PATH=... node tests/ui.mjs [reader|crop|touch|answers|ink|extras|sync]
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "playwright-core");
const root = fileURLToPath(new URL("..", import.meta.url));
const { PDFDocument, StandardFonts, degrees, rgb, PDFName, PDFString } = require(root + "web/vendor/pdf-lib/pdf-lib.min.js");
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const TARGET = { x: 300, y: 420, w: 120, h: 70 }; // a magenta box on every page, in PDF points

async function makePdf(pages = 14) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) {
    const page = pdf.addPage(i === 5 ? [842, 595] : [595, 842]);
    page.setRotation(degrees([0, 90, 180, 270][i % 4]));
    if (i % 5 === 4) page.setCropBox(40, 60, 500, 700);
    page.drawText(`Lecture page ${i + 1}: the transistor works like a switch.`, { x: 60, y: 520, size: 16, font });
    page.drawText(i === 9 ? "A needle in the haystack." : "Voltage on the gate controls the current.", { x: 60, y: 380, size: 14, font });
    page.drawRectangle({ x: TARGET.x, y: TARGET.y, width: TARGET.w, height: TARGET.h, color: rgb(1, 0, 1) });
  }
  const link = pdf.context.register(pdf.context.obj({
    Type: "Annot", Subtype: "Link", Rect: [60, 600, 260, 640], Border: [0, 0, 1], Dest: [pdf.getPage(7).ref, PDFName.of("Fit")],
  }));
  pdf.getPage(0).node.set(PDFName.of("Annots"), pdf.context.obj([link]));
  const outline = pdf.context.nextRef(), item = pdf.context.nextRef();
  pdf.context.assign(item, pdf.context.obj({ Title: PDFString.of("Chapter two"), Parent: outline, Dest: [pdf.getPage(6).ref, PDFName.of("Fit")] }));
  pdf.context.assign(outline, pdf.context.obj({ Type: "Outlines", First: item, Last: item, Count: 1 }));
  pdf.catalog.set(PDFName.of("Outlines"), outline);
  return Buffer.from(await pdf.save());
}

const PASSWORD = "correct horse";
let current;
async function setup({ width = 1280, height = 800, open = true } = {}) {
  const server = spawn("python3", ["-W", "ignore", root + "tests/fake_app.py"], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const { url } = await read();
  const fake = async (command = { report: 1 }) => { server.stdin.write(JSON.stringify(command) + "\n"); return read(); };
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, acceptDownloads: true, colorScheme: "light" });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  // Headless Chromium stops producing frames when nothing changes; a real screen does not.
  await page.addInitScript(() => { const tick = () => requestAnimationFrame(tick); tick(); });
  const problems = [];
  page.on("pageerror", (e) => problems.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/status of 4\d\d|status of 50/.test(m.text())) problems.push(m.text()); });
  page.on("dialog", (d) => d.accept());
  await page.goto(url);
  await page.fill("#loginPassword", PASSWORD);
  await page.click("#loginButton");
  await page.waitForSelector("#login", { state: "hidden" });
  const cdp = await context.newCDPSession(page);
  const t = {
    page, url, fake, cdp, problems, context,
    shot: (name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png` }),
    close: async () => { await browser.close(); server.kill(); },
    menu: async (item, opener = "#moreButton") => { await page.click(opener); await page.click(item); },
    ready: () => page.waitForSelector("#loading", { state: "hidden" }).then(() => page.waitForSelector(".page[data-page-number='1'] canvas, .page canvas")),
    goTo: async (n) => { await page.fill("#pageInput", String(n)); await page.press("#pageInput", "Enter"); await t.rendered(n); },
    rendered: (n) => page.waitForSelector(`.page[data-page-number="${n}"][data-loaded] .ink`),
    db: (store) => page.evaluate((s) => new Promise((ok) => {
      indexedDB.open("circle").onsuccess = ({ target: { result: db } }) => {
        db.transaction(s).objectStore(s).getAll().onsuccess = (r) => { db.close(); ok(r.target.result); };
      };
    }), store),
    connect: async () => {
      await page.click("[data-open=settings]:visible");
      await page.click("text=Continue with ChatGPT");
      await page.waitForSelector("#welcome[open]");
      await page.click("#welcome button");
      await page.waitForFunction(() => document.querySelector("#model").value === "vision-one" && !document.querySelector("#modelHint").textContent);
      await page.click("#settings [data-close]");
    },
    /** Bounding box of magenta on screen, measured from a screenshot. */
    findTarget: async () => boxOf(t, (await page.screenshot({ type: "png" })).toString("base64"), 2),
    loop: async (box, margin = 12, type = "mouse") => {
      const cx = box.x + box.w / 2, cy = box.y + box.h / 2, steps = 40;
      const point = (i) => ({ // a rounded square, so its bounding box is exactly target plus margin
        x: cx + Math.max(-1, Math.min(1, 1.3 * Math.cos((i / steps) * 2 * Math.PI))) * (box.w / 2 + margin),
        y: cy + Math.max(-1, Math.min(1, 1.3 * Math.sin((i / steps) * 2 * Math.PI))) * (box.h / 2 + margin),
      });
      const send = (kind, p) => cdp.send("Input.dispatchMouseEvent", { type: kind, ...p, button: "left", buttons: 1, clickCount: 1, pointerType: type });
      await send("mousePressed", point(0));
      for (let i = 1; i <= steps; i++) await send("mouseMoved", point(i));
      await send("mouseReleased", point(steps));
    },
  };
  current = t;
  if (open) {
    await page.setInputFiles("#fileInput", { name: "Electronics – محاضرة 1.pdf", mimeType: "application/pdf", buffer: await makePdf() });
    await t.ready();
    await t.rendered(1);
  }
  return t;
}

function boxOf(t, base64, density = 1, mime = "image/png") {
  return t.page.evaluate(async ([data, density, mime]) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: mime }));
    const canvas = new OffscreenCanvas(image.width, image.height), ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const { data: px } = ctx.getImageData(0, 0, image.width, image.height);
    let [l, r, top, b] = [1e9, -1, 1e9, -1];
    for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
      const i = (y * image.width + x) * 4;
      if (px[i] > 200 && px[i + 1] < 90 && px[i + 2] > 200) { l = Math.min(l, x); r = Math.max(r, x); top = Math.min(top, y); b = Math.max(b, y); }
    }
    return { x: l / density, y: top / density, w: (r - l + 1) / density, h: (b - top + 1) / density, W: image.width / density, H: image.height / density };
  }, [base64, density, mime]);
}

/** Waits until an async check becomes true. */
async function until(check, what, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) if (await check()) return;
  throw new Error(`timed out waiting for ${what}`);
}

const lastCrop = (t) => t.page.evaluate(() => new Promise((ok) => {
  indexedDB.open("circle").onsuccess = (e) => {
    e.target.result.transaction("circles").objectStore("circles").getAll().onsuccess = async (r) => {
      const c = r.target.result.sort((a, b) => a.num - b.num).at(-1);
      const bytes = new Uint8Array(await c.crop.arrayBuffer());
      ok({ num: c.num, page: c.page, text: c.pageText, data: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")) });
    };
  };
}));

/** Zoom, then scroll so the target is in the middle of the screen. */
async function bring(t, n, zoom) {
  const { page } = t;
  await t.goTo(n);
  await page.evaluate(async ([zoom]) => {
    const { zoomBy, viewer } = await import("./reader.js");
    zoomBy(zoom / viewer.currentScale, 0, 0, null, -1);
  }, [zoom]);
  await page.waitForTimeout(150);
  await page.evaluate(async ([n, T]) => {
    const { viewer, container } = await import("./reader.js");
    const view = viewer.getPageView(n - 1);
    const [x, y] = view.viewport.convertToViewportPoint(T.x + T.w / 2, T.y + T.h / 2);
    const p = view.div.getBoundingClientRect(), c = container.getBoundingClientRect();
    container.scrollBy(p.left + x - (c.left + c.width / 2), p.top + y - (c.top + c.height / 2) + 37);
  }, [n, TARGET]);
  await t.rendered(n);
  await page.waitForFunction((n) => !document.querySelector(`.page[data-page-number="${n}"].loading`), n);
  await page.waitForTimeout(350);
}

async function pinch(t, [ax, ay, bx, by], [cx, cy, dx, dy], steps = 12) {
  const send = (type, points) => t.cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  const at = (f) => [{ x: ax + (cx - ax) * f, y: ay + (cy - ay) * f, id: 1 }, { x: bx + (dx - bx) * f, y: by + (dy - by) * f, id: 2 }];
  await send("touchStart", [at(0)[0]]);
  await send("touchStart", at(0));
  for (let i = 1; i <= steps; i++) { await send("touchMove", at(i / steps)); await t.page.waitForTimeout(16); }
  await send("touchEnd", []);
}
const swipe = async (t, x, y, toX, toY) => {
  await t.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let i = 1; i <= 10; i++) await t.cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + ((toX - x) * i) / 10, y: y + ((toY - y) * i) / 10 }] });
  await t.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
};
const scale = (t) => t.page.evaluate(() => Number(getComputedStyle(document.querySelector("#viewer")).getPropertyValue("--scale-factor")));
const scrollTop = (t) => t.page.evaluate(() => document.querySelector("#viewerContainer").scrollTop);

const groups = {
  async reader() {
    const t = await setup({ open: false }), { page } = t;
    await t.shot("library-empty");
    await page.setInputFiles("#fileInput", { name: "x.pdf", mimeType: "application/pdf", buffer: Buffer.from("not a pdf") });
    await page.waitForSelector("text=That file isn't a PDF.");
    await page.setInputFiles("#fileInput", { name: "broken.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7 broken") });
    await page.waitForSelector("text=This PDF is damaged");
    assert.deepEqual(t.problems.splice(0), ["InvalidPDFException"]); // logged on purpose
    await page.waitForSelector("#files li");
    await page.click("#files [title=Remove]");
    await page.waitForSelector("#recent", { state: "hidden" });
    const physics = await makePdf(40);
    await page.setInputFiles("#fileInput", { name: "Physics.pdf", mimeType: "application/pdf", buffer: physics });
    await t.ready();
    await t.rendered(1);
    await t.shot("reader");

    // link, outline, thumbnails, page jump
    await page.click(".annotationLayer a");
    await page.waitForFunction(() => document.querySelector("#pageInput").value === "8");
    await page.click("#toggleSide");
    await page.waitForFunction(() => document.querySelector(".thumb canvas").width > 0);
    await page.waitForTimeout(400);
    await t.shot("thumbnails");
    await page.click("[data-tab=outline]");
    await page.click("text=Chapter two");
    await page.waitForFunction(() => document.querySelector("#pageInput").value === "7");
    await page.click("#toggleSide");
    await page.fill("#pageInput", "999");
    await page.press("#pageInput", "Enter");
    await page.waitForSelector("text=pages 1 to 40");

    // search
    await page.click("#search");
    await page.fill("#findInput", "needle");
    await page.waitForFunction(() => document.querySelector("#findCount").textContent === "1 of 1" && document.querySelector("#pageInput").value === "10");
    await page.fill("#findInput", "zzzz");
    await page.waitForFunction(() => document.querySelector("#findCount").textContent === "No matches");
    await page.click("#findClose");

    // zoom: two fingers, buttons, fit
    await t.goTo(3);
    const before = await scale(t);
    const under = () => page.evaluate(() => { // which part of page 3 is between the fingers
      const r = document.querySelector(".page[data-page-number='3']").getBoundingClientRect();
      return [(650 - r.left) / r.width, (400 - r.top) / r.height];
    });
    const [px, py] = await under();
    await pinch(t, [600, 400, 700, 400], [500, 400, 800, 400]);
    const [qx, qy] = await under();
    assert(Math.abs(px - qx) < 0.01 && Math.abs(py - qy) < 0.01, `page slid while zooming: ${[px, py, qx, qy]}`);
    const zoomed = await scale(t);
    assert(zoomed / before > 2 && zoomed / before < 3.2, `pinch zoom ${zoomed / before}`);
    await page.click("#fit");
    assert(Math.abs(await scale(t) - before) < 0.01);
    const y = await scrollTop(t);
    await swipe(t, 600, 600, 600, 300);
    await page.waitForTimeout(300);
    assert(await scrollTop(t) > y + 150, "one finger scrolls");

    // memory: only pages near the current one keep a canvas
    for (let n = 1; n <= 30; n += 2) await t.goTo(n);
    await page.waitForTimeout(700);
    const canvases = await page.evaluate(() => document.querySelectorAll("#viewer .canvasWrapper").length);
    const pixels = await page.evaluate(() => [...document.querySelectorAll("#viewer canvas")].reduce((s, c) => s + c.width * c.height, 0));
    assert(canvases <= 9, `${canvases} pages rendered`);
    console.log(`  pages kept rendered: ${canvases}, canvas memory: ${Math.round(pixels * 4 / 1e6)} MB`);

    // bookmarks, dark mode, resume after reload and after going back
    await t.goTo(12);
    await page.click("#bookmark");
    await t.menu("#dark");
    await page.waitForTimeout(900);
    await t.shot("dark");
    await page.reload();
    await t.ready();
    await page.waitForFunction(() => document.querySelector("#pageInput").value === "12");
    assert.equal(await page.getAttribute("#bookmark", "aria-pressed"), "true");
    assert.equal(await page.getAttribute("html", "data-theme"), "dark");
    await page.goBack(); // the tablet's Back button returns to the files
    await page.waitForSelector("#files img");
    await t.shot("library-dark");
    assert.match(await page.textContent("#files"), /Page 12 of 40/);

    // same file again: recognised, not duplicated
    await page.setInputFiles("#fileInput", { name: "Physics again.pdf", mimeType: "application/pdf", buffer: physics });
    await t.ready();
    assert.equal(await page.textContent("#docName"), "Physics");
    assert.equal((await t.db("docs")).length, 1);
    return t;
  },

  async crop() {
    const t = await setup(), { page } = t;
    await page.click("[data-tool=circle]");
    let worst = 0, count = 0;
    const check = async (label, n) => {
      const seen = await t.findTarget();
      assert(seen.w > 5, `target not on screen: ${label}`);
      const margin = 12;
      const before = (await t.db("circles")).length;
      await t.loop(seen, margin);
      await until(async () => (await t.db("circles")).length > before, `a saved circle: ${label}`);
      const crop = await lastCrop(t);
      assert.equal(crop.page, n, label);
      const got = await boxOf(t, crop.data, 1, "image/jpeg");
      assert.equal(Math.max(got.W, got.H), 1200, label);
      // Expected: target centred, surrounded by the drawn margin plus 5% of the loop's box.
      const loopW = seen.w + 2 * margin, loopH = seen.h + 2 * margin;
      const want = { x: (margin + 0.05 * loopW) / (1.1 * loopW), y: (margin + 0.05 * loopH) / (1.1 * loopH), w: seen.w / (1.1 * loopW), h: seen.h / (1.1 * loopH) };
      const have = { x: got.x / got.W, y: got.y / got.H, w: got.w / got.W, h: got.h / got.H };
      for (const k of "xywh") {
        const off = Math.abs(want[k] - have[k]);
        worst = Math.max(worst, off);
        assert(off < 0.03, `${label}: ${k} expected ${want[k].toFixed(3)}, got ${have[k].toFixed(3)}`);
      }
      count++;
      await page.click("#closePanel");
    };
    // Pages 1-4 are stored at 0, 90, 180 and 270 degrees; 5 and 10 have an offset crop box; 6 is landscape.
    for (const [n, zoom] of [[1, 0.6], [1, 2.1], [2, 0.9], [3, 1.4], [4, 2.7], [5, 0.8], [6, 1.2], [10, 1.7]]) {
      await bring(t, n, zoom);
      await check(`page ${n} at zoom ${zoom}`, n);
    }
    for (const turn of [90, 180, 270]) {
      await t.menu("#rotate");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
      await bring(t, turn === 180 ? 5 : 2, 1.1);
      await check(`view rotated ${turn}`, turn === 180 ? 5 : 2);
    }
    console.log(`  ${count} crops, worst error ${(worst * 100).toFixed(2)}% of the picture`);
    const crop = await lastCrop(t);
    assert.match(crop.text, /Voltage on the gate/);
    return t;
  },

  async touch() {
    const t = await setup(), { page } = t;
    await page.click("[data-tool=circle]");
    // tiny strokes are ignored
    const total = 0;
    await t.loop({ x: 500, y: 300, w: 2, h: 2 }, 2);
    await page.waitForSelector("text=Draw a loop around");
    assert.equal((await t.db("circles")).length, total);

    // two fingers zoom while the circle tool is on, and never leave a stroke; one finger circles
    const s = await scale(t);
    await pinch(t, [600, 300, 700, 300], [500, 300, 800, 300]);
    assert(await scale(t) > s * 1.8, "pinch in circle mode");
    assert.equal((await t.db("circles")).length, total);
    const top = await scrollTop(t);
    await pinch(t, [600, 500, 700, 500], [600, 300, 700, 300]);
    assert(await scrollTop(t) > top + 120, "two fingers scroll in circle mode");
    assert.equal(await page.evaluate(() => document.querySelectorAll(".strokes path").length), 0);

    // the first pen stroke turns on pen-only: the pen draws, a finger scrolls, two fingers still zoom
    const count = async (n) => until(async () => (await t.db("marks")).length === n, `${n} marks`);
    await t.goTo(3);
    await page.click("#fit");
    await page.click("[data-tool=pen]");
    await t.loop({ x: 500, y: 400, w: 90, h: 60 }, 5, "pen");
    await count(1);
    await page.waitForSelector("text=only the pen draws");
    await page.waitForTimeout(800);
    const from = await scrollTop(t);
    await swipe(t, 600, 600, 600, 300);
    await page.waitForTimeout(400);
    assert(await scrollTop(t) > from + 150, "a finger scrolls while the pen tool is on");
    const fit = await scale(t);
    await pinch(t, [600, 300, 700, 300], [500, 300, 800, 300]);
    assert(await scale(t) > fit * 1.8, "pinch in pen-only mode");
    await count(1);
    // Chromium can't imitate a stylus touch, so check that the page would stop it, and only it, from scrolling.
    const stopped = await page.evaluate(() => {
      const target = document.querySelector("#viewerContainer .page canvas"), box = document.querySelector("#viewerContainer").getBoundingClientRect();
      const at = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, bubbles: true, cancelable: true };
      const on = document.elementFromPoint(at.clientX, at.clientY) || target;
      document.querySelector("#viewerContainer").setPointerCapture = () => {};
      return ["pen", "touch"].map((pointerType) => {
        on.dispatchEvent(new PointerEvent("pointerdown", { ...at, pointerType, pointerId: 77 }));
        const touch = new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [new Touch({ identifier: 1, target: on, clientX: at.clientX, clientY: at.clientY })] });
        on.dispatchEvent(touch);
        on.dispatchEvent(new PointerEvent("pointercancel", { ...at, pointerType, pointerId: 77 }));
        return touch.defaultPrevented;
      });
    });
    assert.deepEqual(stopped, [true, false]);

    // and it can be switched back
    await page.click("[data-open=settings]:visible");
    assert.equal(await page.inputValue("#draw"), "pen");
    await page.selectOption("#draw", "both");
    await page.click("#settings [data-close]");
    await page.waitForTimeout(800);
    await swipe(t, 500, 500, 700, 420);
    await count(2);
    return t;
  },

  async answers() {
    const t = await setup(), { page } = t;
    const circleIt = async () => {
      if (await page.getAttribute("[data-tool=circle]", "aria-pressed") !== "true") await page.click("[data-tool=circle]");
      await t.loop(await t.findTarget(), 14, "pen");
      await page.waitForSelector("#panel:not([hidden])");
    };
    const idle = () => page.waitForSelector("#send:not([hidden])");
    const answer = () => page.locator("#turns .answer").last();
    const drag = async (x, y, toX, toY) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(toX, toY, { steps: 6 });
      await page.mouse.up();
    };

    // works without ChatGPT: the crop is kept and the message says what to do
    await circleIt();
    await page.waitForSelector("text=Connect ChatGPT in Settings");
    assert(await page.evaluate(() => document.querySelector("#cropPreview").naturalWidth) === 1200);
    await page.click("#closePanel");

    await t.connect();
    assert(await page.isVisible("#reader"), "back in the same file after sign-in");
    await t.rendered(1);
    await page.click(".marker");
    await page.click("#retry");
    await page.waitForSelector("#turns >> text=الفكرة الرئيسية");
    await idle();
    await t.shot("answer-landscape");
    const room = await page.evaluate(() => document.querySelector("#panelBody").clientHeight / innerHeight);
    assert(room > 0.7, `the answer gets ${Math.round(room * 100)}% of the height`);

    // dragging the edge resizes both sides, the whole page stays visible, and the size is remembered
    const whole = () => page.evaluate(() => {
      const p = document.querySelector(".page").getBoundingClientRect(), c = document.querySelector("#viewerContainer").getBoundingClientRect();
      return p.left >= c.left - 1 && p.right <= c.right + 1;
    });
    const panelLeft = async () => (await page.locator("#panel").boundingBox()).x;
    assert(await whole(), "page fits beside the answer");
    await drag(await panelLeft() + 2, 430, 600, 430);
    assert(Math.abs(await panelLeft() - 598) < 4, `panel edge at ${await panelLeft()}`);
    assert(await whole(), "page fits again after resizing");
    await page.waitForTimeout(400);
    await t.shot("answer-wide");
    await page.click("#cropToggle");
    assert(await page.isVisible("#cropPreview"));
    await page.click("#cropPreview");
    await page.click("#panelMoreButton");
    const letters = () => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("#turns")).fontSize));
    const small = await letters();
    await page.click("#textBigger");
    assert(await letters() > small);
    await t.shot("panel-menu");
    await page.keyboard.press("Escape");
    assert.equal(await answer().getAttribute("dir"), "rtl");
    assert.equal(await page.locator("#turns strong").first().textContent(), "transistor");
    assert.equal(await page.locator("#turns ol li").count(), 2);
    assert.equal(await page.locator("#turns img").count(), 0, "AI output is never HTML");
    assert.match(await answer().textContent(), /<img src=x onerror/);
    let { requests, last } = await t.fake();
    assert.equal(requests, 1);
    assert.match(last.input[0].content[1].image_url, /^data:image\/jpeg;base64,/);
    await page.waitForFunction(() => document.querySelector("#counter").textContent === "1 / 50");

    // buttons and follow-ups send the conversation; language sticks
    await t.fake({ answer: ["The **gate** controls the current."] });
    await page.click("#actions >> text=English");
    await idle();
    assert.equal(await answer().getAttribute("dir"), "ltr");
    await page.fill("#followUp", "Why?");
    await page.click("#send");
    await idle();
    ({ requests, last } = await t.fake());
    assert.equal(requests, 3);
    assert.match(last.instructions, /English is requested/);
    assert.deepEqual(last.input.slice(1).map((m) => m.role), ["assistant", "user", "assistant", "user"]);
    assert.equal(last.input.at(-1).content, "Why?");

    // reopening never calls ChatGPT
    await page.click("#closePanel");
    await page.reload();
    await t.ready();
    await t.rendered(1);
    await page.click(".marker");
    await page.waitForSelector("#turns >> text=الفكرة الرئيسية");
    assert.equal((await t.fake()).requests, 3);
    assert(Math.abs(await panelLeft() - 598) < 4, "size kept after a reload");

    // an expired token recovers quietly; a failed retry keeps the saved answer
    await t.fake({ expire: 1 });
    await page.click("#retry");
    await idle();
    assert.equal((await t.fake()).refreshes, 1);
    await t.fake({ api_error: [{ error: { code: "subscription_sharing_usage_limit_exceeded" } }, 429] });
    await page.click("#retry");
    await page.waitForSelector(".problem >> text=Manage usage");
    assert.match(await answer().textContent(), /The gate controls the current/);
    await t.shot("plan-limit");

    // a long answer starts at the top of the panel instead of running away
    await t.fake({ api_error: null, answer: Array(60).fill("A line of the answer.\n") });
    await page.fill("#followUp", "Long one");
    await page.press("#followUp", "Enter");
    await idle();
    const gap = await page.evaluate(() => [...document.querySelectorAll(".question")].at(-1).getBoundingClientRect().top - document.querySelector("#panelBody").getBoundingClientRect().top);
    assert(gap >= 0 && gap < 20, `newest question sits ${gap}px from the top`);

    // Stop keeps what arrived
    await t.fake({ api_error: null, piece_delay: 0.15, answer: Array(80).fill("word ") });
    await page.fill("#followUp", "Tell me more");
    await page.press("#followUp", "Enter");
    await page.waitForFunction(() => document.querySelector("#turns").lastElementChild.textContent.includes("word word"));
    await page.click("#stop");
    await page.waitForSelector("text=Stopped.");

    // a long think shows that it is alive, and can be stopped
    await t.fake({ stall: 6 });
    await page.fill("#followUp", "Slow one");
    await page.press("#followUp", "Enter");
    await page.waitForFunction(() => /^ChatGPT is thinking… [2-4] s$/.test(document.querySelector("#waiting")?.textContent));
    await t.shot("thinking");
    await page.click("#stop");
    await page.waitForFunction(() => !document.querySelector("#waiting"));
    await t.fake({ stall: 0, piece_delay: 0, answer: ["تمام، هاد الـ gate بفتح وبسكر."] });

    // portrait bottom sheet, two circles, delete
    await page.setViewportSize({ width: 800, height: 1280 });
    await page.click("#closePanel");
    await page.waitForTimeout(500);
    await circleIt();
    await idle();
    await page.waitForTimeout(400);
    await t.shot("answer-portrait");
    assert.deepEqual(await page.locator(".marker").allTextContents(), ["1", "2"]);
    const sheet = await page.locator("#panel").boundingBox();
    assert(sheet.y > 500 && sheet.width === 800, "bottom sheet");
    await swipe(t, 400, sheet.y + 2, 400, 400);
    assert(Math.abs((await page.locator("#panel").boundingBox()).y - 398) < 4, "the sheet follows the finger");
    await t.shot("answer-portrait-tall");
    await t.menu("#deleteCircle", "#panelMoreButton");
    await page.waitForFunction(() => document.querySelectorAll(".marker").length === 1);
    assert.equal((await t.db("circles")).length, 1);

    // settings: model that can't read images, limit, disconnect
    await page.click("#reader [data-open=settings]");
    await page.waitForSelector("#modelRow:not([hidden])");
    assert.equal(await page.inputValue("#speed"), "fast");
    await page.selectOption("#speed", "thorough");
    await until(async () => (await page.evaluate(async () => (await import("./api.js")).get("/api/status"))).speed === "thorough");
    await t.shot("settings");
    assert.deepEqual(await page.locator("#model option").allTextContents(), ["Vision One", "Text Only (can't read images)"]);
    await page.selectOption("#model", "text-only");
    await page.waitForSelector("text=can't see what you circle");
    await page.fill("#limit", "7");
    await page.press("#limit", "Tab");
    await page.waitForFunction(() => document.querySelector("#counter").textContent.endsWith("/ 7"));
    await page.click("text=Disconnect");
    await page.waitForSelector("text=ChatGPT is disconnected.");
    await page.waitForSelector("text=Use a different account");
    await page.click("#settings [data-close]");
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }) + document.cookie);
    assert(!/access-|refresh-|eyJ/.test(stored), "no tokens in the browser");
    return t;
  },

  async ink() {
    const t = await setup(), { page } = t;
    const marks = async () => (await t.db("marks")).length;
    const saved = (n) => until(async () => (await marks()) === n, `${n} saved marks`);
    await page.evaluate(() => { localStorage.draw = "both"; });
    const target = await t.findTarget();

    await page.click("[data-tool=pen]");
    await t.loop(target, 20, "pen");
    await saved(1);
    await page.click("[data-tool=highlighter]");
    const y = target.y - 70;
    await swipe(t, target.x - 80, y, target.x + 160, y + 6); // soon after the stylus: treated as a palm
    assert.equal(await marks(), 1, "touch right after the stylus is ignored");
    await page.waitForTimeout(800);
    await swipe(t, target.x - 80, y, target.x + 160, y + 6);
    await saved(2);
    await page.click("[data-tool=note]");
    await page.mouse.click(target.x + 220, target.y + 20);
    await page.fill("#noteText", "ملاحظة: الـ gate بتحكم بالتيار 100%\nRemember Ohm's law");
    await page.click("#noteDialog >> text=Save");
    await saved(3);
    await page.waitForSelector(".note");
    await t.shot("notes");

    // palm + stylus together: only the stylus draws, nothing scrolls
    await page.click("[data-tool=pen]");
    const top = await scrollTop(t);
    await t.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 900, y: 700 }] });
    await t.loop({ x: 400, y: 600, w: 60, h: 40 }, 5, "pen");
    await t.cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await saved(4);
    assert.equal(await scrollTop(t), top);

    // undo, redo, eraser
    await page.click("#undo");
    await saved(3);
    await page.click("#redo");
    await saved(4);
    await page.click("[data-tool=eraser]");
    await page.mouse.move(380, 600);
    await page.mouse.down();
    await page.mouse.move(520, 640, { steps: 8 });
    await page.mouse.up();
    await saved(3);
    await page.click("#undo");
    await saved(4);
    await page.click("#undo"); // removes the extra stroke again
    await saved(3);

    // highlight selected text
    await page.click("[data-tool=eraser]");
    await page.locator(".page[data-page-number='1'] .textLayer span").first().selectText();
    await page.click("#highlightSelection");
    await saved(4);
    const rects = (await t.db("marks")).find((m) => m.type === "rects");
    assert.equal(rects.rects.length, 1);
    assert(Math.abs(rects.rects[0][0] - 60) < 3 && rects.rects[0][1] < 522 && rects.rects[0][3] > 528, `selection box ${rects.rects[0]}`);

    // notes and strokes on rotated pages, then export
    for (const n of [2, 3, 4]) {
      await bring(t, n, 0.9);
      const seen = await t.findTarget();
      await page.click("[data-tool=note]");
      await page.mouse.click(Math.min(seen.x + seen.w + 20, 1000), seen.y + 10);
      await page.fill("#noteText", `صفحة ${n}: شرح الـ transistor بشكل بسيط`);
      await page.click("#noteDialog >> text=Save");
      await page.waitForFunction((n) => document.querySelector(`.page[data-page-number="${n}"] .note`), n);
      await page.click("[data-tool=pen]");
      await t.loop(seen, 14, "pen");
      await page.click("[data-tool=pen]");
      await page.waitForTimeout(800);
    }
    await saved(10);
    const file = await savedCopy(t);
    const copy = readFileSync(file);
    assert.equal((await PDFDocument.load(copy)).getPageCount(), 14);
    // Compare the page as seen in Circle with the same page of the exported copy, opened in Circle.
    for (const n of [1, 2, 3, 4]) await compare(t, n, copy);
    await page.setInputFiles("#fileInput", { name: "copy.pdf", mimeType: "application/pdf", buffer: copy });
    await page.waitForFunction(() => document.querySelector("#docName").textContent === "copy");
    await t.ready();
    for (const n of [1, 2]) { await t.goTo(n); await page.waitForTimeout(400); await t.shot(`exported-${n}`); }
    return t;
  },
};

groups.extras = async () => {
  const t = await setup(), { page } = t;
  const shows = (text) => page.waitForSelector(`#cards >> text=${text}`);

  // flashcards: empty, then two circles
  await t.menu("#openCards");
  await shows("No cards yet");
  await page.click("#cards [data-close]");
  await t.connect();
  await t.rendered(1);
  for (const margin of [12, 30]) {
    await page.click("[data-tool=circle]");
    await t.loop(await t.findTarget(), margin, "pen");
    await page.waitForSelector("#retry:visible");
    await page.click("[data-tool=circle]");
    if (margin === 12) await page.click("#closePanel");
    await page.waitForTimeout(400);
  }
  const { requests } = await t.fake();
  await t.menu("#openCards");
  await shows("2 left");
  assert.equal(await page.locator("#card .answer").count(), 0, "the answer starts hidden");
  await page.click("text=Show answer");
  await shows("الفكرة الرئيسية");
  await t.shot("flashcard");
  await page.click("#cards >> text=Again"); // goes to the back of the pile
  await shows("2 left");
  for (const left of ["1 left", "All done for now"]) {
    await page.click("text=Show answer");
    await page.click("text=I knew it");
    await shows(left);
  }
  const days = (c) => Math.round((c.due - new Date().setHours(0, 0, 0, 0)) / 864e5);
  await until(async () => (await t.db("circles")).every((c) => days(c) === 1 && c.step === 1), "cards due tomorrow");
  await page.click("text=Practise all again");
  await page.click("text=Show answer");
  await page.click("text=I knew it");
  await shows("1 left");
  await page.click("#cards [data-close]");
  await t.menu("#openCards");
  await shows("All done for now"); // extra practice moved nothing
  assert((await t.db("circles")).every((c) => days(c) === 1));
  await page.evaluate(async () => { for (const c of (await import("./circle.js")).list()) c.due = Date.now() - 1; });
  await page.click("#cards [data-close]");
  await t.menu("#openCards");
  await page.click("text=Show answer");
  await page.click("text=I knew it");
  await until(async () => (await t.db("circles")).some((c) => days(c) === 3 && c.step === 2), "second time waits 3 days");
  await page.click("#cards [data-close]");
  assert.equal((await t.fake()).requests, requests, "flashcards never contact ChatGPT");

  // read aloud, with a pretend voice
  const pretend = (list) => page.evaluate((list) => {
    window.said = [];
    speechSynthesis.getVoices = () => list;
    speechSynthesis.speak = (u) => said.push(u);
    window.SpeechSynthesisUtterance = function (text) { this.text = text; };
  }, list);
  await pretend([{ lang: "ar-XA", localService: false }, { lang: "en-US", localService: true }]);
  await page.click("#listen");
  await page.waitForSelector("text=has no Arabic voice"); // an online voice would send the answer away
  await pretend([{ lang: "ar_XA", localService: true }]);
  await page.click("#listen");
  await page.waitForFunction(() => said.length === 4 && said[0].lang === "ar_XA");
  assert(!(await page.evaluate(() => said.map((u) => u.text).join(""))).includes("*"));
  assert.equal(await page.getAttribute("#listen", "aria-pressed"), "true");
  await page.evaluate(() => said.at(-1).onend());
  assert.equal(await page.getAttribute("#listen", "aria-pressed"), "false");
  await page.click("#listen");
  await page.waitForFunction(() => said.length === 8);
  await page.click("#closePanel");
  assert.equal(await page.getAttribute("#listen", "aria-pressed"), "false", "closing the panel stops the voice");

  // focus timer: starts, survives a reload, rolls into a break, can be stopped
  await t.menu("#startTimer");
  await page.waitForFunction(() => /^2[45]:\d\d$/.test(document.querySelector("#timer").textContent));
  await page.click("#moreButton");
  await page.waitForTimeout(200);
  await t.shot("menu");
  await page.keyboard.press("Escape");
  await page.evaluate(() => { localStorage.timer = JSON.stringify({ phase: "focus", end: Date.now() + 3000 }); });
  await page.reload();
  await t.ready();
  await page.waitForSelector("text=Take a 5-minute break");
  await page.waitForFunction(() => /^Break [45]:\d\d$/.test(document.querySelector("#timer").textContent));
  await page.click("#timer");
  assert(await page.isHidden("#timer"));
  assert.equal(await page.evaluate(() => localStorage.timer), undefined);

  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await t.menu("#fullScreen");
    await page.waitForFunction(() => document.fullscreenElement);
    await t.menu("#fullScreen");
    await page.waitForFunction(() => !document.fullscreenElement);
  } else console.log("  full screen is not available in this browser, not tested");
  return t;
};

groups.sync = async () => {
  const t = await setup(), { page } = t;
  const home = new URL("/", t.url).href;
  const now = (p) => p.evaluate(async () => { const { sync } = await import("./sync.js"); await sync(); await sync(); });
  const count = (p, store) => p.evaluate(async (s) => (await (await import("./db.js")).all(s)).length, store);

  // the setup link leaves the address bar
  assert(!page.url().includes("setup="));
  await page.click("[data-tool=pen]");
  await t.loop(await t.findTarget(), 20, "pen");
  await page.click("[data-tool=circle]");
  await t.loop(await t.findTarget(), 14, "pen");
  await page.waitForSelector("text=Connect ChatGPT in Settings");
  await t.goTo(9);
  await page.click("#bookmark");
  await page.waitForTimeout(900); // the page position is saved a moment later
  await until(async () => !(await count(page, "outbox")), "everything to be sent by itself", 15000);

  // a second device: nothing without the password, everything with it
  const other = await t.context.browser().newContext({ viewport: { width: 1000, height: 800 }, hasTouch: true, isMobile: true });
  const two = await other.newPage();
  two.setDefaultTimeout(5000);
  two.on("pageerror", (e) => t.problems.push(String(e)));
  two.on("dialog", (d) => d.accept());
  await two.goto(home);
  await two.keyboard.press("Escape");
  await two.keyboard.press("Escape");
  await two.waitForSelector("#login[open]");
  assert.notEqual(await two.evaluate(() => document.activeElement.id), "loginPassword", "a tap must be what selects the box");
  await two.tap("#loginPassword");
  assert.equal(await two.evaluate(() => document.activeElement.id), "loginPassword");
  await two.tap("#showPassword");
  assert.equal(await two.getAttribute("#loginPassword", "type"), "text");
  await two.fill("#loginPassword", "not the password");
  await two.click("#loginButton");
  await two.waitForSelector("text=That password is wrong.");
  if (SHOTS) await two.screenshot({ path: `${SHOTS}/login.png` });
  await two.fill("#loginPassword", PASSWORD);
  await two.click("#loginButton");
  await two.waitForSelector("#files .file img");
  if (SHOTS) await two.screenshot({ path: `${SHOTS}/second-device.png` });
  await two.click("#files .file");
  await two.waitForSelector(".page[data-page-number='9'] canvas"); // the PDF came from the server, at the same page
  await two.waitForSelector("#bookmark[aria-pressed=true]");
  assert.deepEqual([await count(two, "marks"), await count(two, "circles")], [1, 1]);
  assert(await two.evaluate(async () => (await (await import("./db.js")).all("circles"))[0].crop instanceof Blob));

  // changes made while the server can't be reached wait, survive a reload, and both sides' bookmarks are kept
  await two.fill("#pageInput", "5");
  await two.press("#pageInput", "Enter");
  await two.waitForFunction(() => document.querySelector("#bookmark").getAttribute("aria-pressed") === "false");
  await two.route("**/api/**", (r) => r.abort());
  await two.click("#bookmark");
  await two.waitForTimeout(300);
  await now(two);
  assert(await count(two, "outbox") > 0);
  await two.reload();
  await t.goTo(7);
  await page.click("#bookmark");
  await now(page);
  await two.unroute("**/api/**");
  await now(two);
  await now(page);
  const marks = (p) => p.evaluate(async () => (await (await import("./db.js")).all("docs"))[0].bookmarks);
  assert.deepEqual([await marks(page), await marks(two)], [[5, 7, 9], [5, 7, 9]]);
  await page.waitForSelector("text=changed on another device");

  // removing the file on one device removes it on the other, even while it is open there
  await two.goto(home);
  await two.click("#files [title=Remove]");
  await two.waitForSelector("#recent", { state: "hidden" });
  await now(two);
  await now(page);
  await page.waitForSelector("#recent", { state: "hidden" });
  await now(page);
  await now(two);
  for (const p of [page, two]) for (const store of ["docs", "files", "marks", "circles", "outbox"]) assert.equal(await count(p, store), 0, store);

  // notes from before there were logins are sent on the first sync
  await page.evaluate(async () => {
    const db = await import("./db.js");
    await db.put("marks", { id: "old", doc: "x", page: 1, at: 1 });
    await db.settle(await db.all("outbox"));
    await db.setMeta({ db: "", seq: 0 });
  });
  await now(page);
  await now(two);
  assert.equal(await count(two, "marks"), 1);

  // logging a device out from another one, then logging out here
  await page.click("[data-open=settings]:visible");
  await page.waitForSelector("text=Everything is saved on the server.");
  await t.shot("devices");
  await page.locator("#devices li", { hasNotText: "this device" }).getByText("Log out").click();
  await page.waitForFunction(() => document.querySelectorAll("#devices li").length === 1);
  await now(two);
  await two.waitForSelector("#login[open]");
  await page.click("#devices >> text=Log out");
  await page.waitForSelector("#login[open]");
  assert.equal(await count(page, "marks"), 0, "logging out clears this browser");
  return t;
};

async function savedCopy(t) {
  const [download] = await Promise.all([t.page.waitForEvent("download"), t.menu("#export")]);
  return download.path();
}

/** Where are the note and pen colours, on screen in Circle versus in the exported file? */
async function compare(t, n, copy) {
  const { page } = t;
  await t.goTo(n);
  await page.waitForTimeout(300);
  const boxes = await page.evaluate(async ([n, data]) => {
    const { viewer } = await import("./reader.js");
    const view = viewer.getPageView(n - 1), p = view.div.getBoundingClientRect();
    const share = (r) => [(r.left - p.left) / p.width, (r.top - p.top) / p.height, (r.right - p.left) / p.width, (r.bottom - p.top) / p.height];
    const onScreen = { note: share(view.div.querySelector(".note").getBoundingClientRect()), pen: share(view.div.querySelector(".strokes path").getBoundingClientRect()) };
    const pdf = await pdfjsLib.getDocument({ data: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) }).promise;
    const sheet = await pdf.getPage(n), viewport = sheet.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width; canvas.height = viewport.height;
    await sheet.render({ canvas, viewport }).promise;
    const px = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    const find = (test) => {
      let [l, tp, r, b] = [1e9, 1e9, -1, -1];
      for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
        const i = (y * canvas.width + x) * 4;
        if (test(px[i], px[i + 1], px[i + 2])) { l = Math.min(l, x); r = Math.max(r, x); tp = Math.min(tp, y); b = Math.max(b, y); }
      }
      return [l / canvas.width, tp / canvas.height, (r + 1) / canvas.width, (b + 1) / canvas.height];
    };
    return { onScreen, exported: { note: find((r, g, b) => r === 255 && Math.abs(g - 246) < 3 && Math.abs(b - 194) < 4), pen: find((r, g, b) => Math.abs(r - 31) < 6 && Math.abs(g - 63) < 6 && Math.abs(b - 191) < 6) } };
  }, [n, copy.toString("base64")]);
  for (const kind of ["note", "pen"]) {
    boxes.onScreen[kind].forEach((v, i) => {
      const slack = kind === "note" && i === 3 ? 0.03 : 0.012; // a note's height may differ by line wrapping
      assert(Math.abs(v - boxes.exported[kind][i]) < slack, `page ${n} ${kind} edge ${i}: screen ${v.toFixed(3)}, export ${boxes.exported[kind][i].toFixed(3)}`);
    });
  }
}

const name = process.argv[2];

for (const group of name ? [name] : Object.keys(groups)) {
  try {
    current = await groups[group]();
    assert.deepEqual(current.problems, [], "browser errors");
    await current.close();
    console.log(`ok    ${group}`);
  } catch (error) {
    await current?.shot(`fail-${group}`);
    console.log(`FAIL  ${group}: ${error.message}\n${error.stack.split("\n").filter((l) => l.includes("ui.mjs")).slice(0, 4).join("\n")}`);
    process.exit(1);
  }
}
process.exit(0);
