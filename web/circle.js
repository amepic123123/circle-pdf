// Circles, their saved answers, and the answer panel.
import * as api from "./api.js";
import * as db from "./db.js";
import { pageText, renderCrop } from "./crop.js";
import { drawPage, pathOf, place } from "./ink.js";
import { $, dirOf, el, renderAnswer, toast } from "./ui.js";
import { hush, speak } from "./speech.js";
import { container, refit, viewer } from "./reader.js";

const ACTIONS = {
  simpler: ["Simpler", "Explain it again in simpler words, as if I am new to this topic."],
  arabic: ["Arabic", "Explain it again in simple Jordanian Arabic.", "ar"],
  english: ["English", "Explain it again in simple English.", "en"],
  example: ["Example", "Give me one short, concrete example of this."],
  quiz: ["Quiz me", "Ask me one short question to check that I understood this. Do not give the answer until I reply."],
};
const FIX = {
  not_signed_in: "settings", plan_off: "settings", bad_model: "settings", no_images: "settings",
  unsupported: "settings", no_models: "settings", daily_limit: "settings", plan_limit: "usage",
};

let doc = "";
let circles = new Map();
let open = null; // the circle shown in the panel
const live = new Map(); // circle id -> AbortController
let hooks = { openSettings() {}, onChange() {} };
export const setHooks = (h) => { hooks = h; };

export const list = () => [...circles.values()].sort((a, b) => a.num - b.num);

export async function loadCircles(docId) {
  for (const controller of live.values()) controller.abort();
  close();
  doc = docId;
  circles = new Map((docId ? await db.ofDoc("circles", docId) : []).map((c) => [c.id, c]));
  hooks.onChange();
}

const deleted = new WeakSet();
export const save = (c) => { if (!deleted.has(c)) db.put("circles", c).catch(() => {}); }; // failures are shown by save-failed

// ---------------------------------------------------------------- making a circle

export async function addCircle(pageView, points) {
  const here = doc;
  const { pdfPage: page, viewport } = pageView;
  try {
    const [crop, text] = await Promise.all([renderCrop(page, points, viewport.rotation), pageText(page).catch(() => "")]);
    if (doc !== here) return;
    const c = {
      id: crypto.randomUUID(), doc, page: pageView.id, num: Math.max(0, ...list().map((x) => x.num)) + 1,
      points, crop, pageText: text.slice(0, 12000), lang: localStorage.lang || "ar", turns: [], at: Date.now(),
    };
    circles.set(c.id, c);
    save(c);
    hooks.onChange();
    show(c);
    await ask(c);
  } catch (error) {
    console.error(error);
    toast("Couldn't read that part of the page. Try circling it again.");
  }
}

const dataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

const waitingText = ({ stage, since }) => `${stage}… ${Math.round((Date.now() - since) / 1000)} s`;

/** Sends the crop, this page's text and the conversation so far. Called only by a tap, never by reopening. */
async function ask(c, question, previous) {
  if (live.has(c.id)) return;
  hush();
  if (question) c.turns.push({ role: "user", ...question });
  const history = c.turns.filter((t) => t.text).map(({ role, text }) => ({ role, text }));
  const reply = { role: "assistant", text: "" };
  const controller = Object.assign(new AbortController(), { stage: "Contacting ChatGPT", since: Date.now() });
  c.turns.push(reply);
  live.set(c.id, controller);
  const clock = setInterval(() => {
    if (open === c && $("#waiting")) $("#waiting").textContent = waitingText(controller);
  }, 1000);
  if (open === c) { render(); toLatest(); }
  try {
    await api.explain({
      image: await dataUrl(c.crop), page: c.page, pageText: c.pageText, lang: c.lang, turns: history,
    }, controller.signal, (piece) => {
      controller.stage = "ChatGPT is thinking";
      reply.text += piece;
      if (piece && open === c) scheduleStream();
    });
  } catch (error) {
    if (error.name === "AbortError") reply.stopped = true;
    else reply.error = error.code ? error : { code: "failed", message: "Something went wrong. Try again." };
  }
  clearInterval(clock);
  if (!reply.text && previous) reply.text = previous.text; // a failed retry must not lose the saved answer
  live.delete(c.id);
  save(c);
  hooks.onChange();
  if (open === c) following(render);
}

function retry(c) {
  const previous = c.turns.at(-1)?.role === "assistant" ? c.turns.pop() : null;
  ask(c, null, previous);
}

function remove(c) {
  if (!confirm(`Delete circle ${c.num} and its answers?`)) return;
  deleted.add(c);
  live.get(c.id)?.abort();
  circles.delete(c.id);
  db.del("circles", c.id).catch(() => {});
  close();
  drawPage(c.page);
  hooks.onChange();
}

// ---------------------------------------------------------------- panel

let cropUrl = "";

export function show(c) {
  hush();
  const before = open;
  open = c;
  URL.revokeObjectURL(cropUrl);
  cropUrl = URL.createObjectURL(c.crop);
  $("#cropPreview").src = $("#cropThumb").src = cropUrl;
  showCrop(false);
  $("#panelTitle").textContent = `Circle ${c.num}, page ${c.page}`;
  $("#followUp").value = "";
  $("#panel").hidden = false;
  $("#side").hidden = true; // leaves room for the page and the answer
  $("#toggleSide").setAttribute("aria-expanded", "false");
  render();
  toLatest();
  if (before && before !== c) drawPage(before.page);
  drawPage(c.page);
  requestAnimationFrame(() => {
    refit();
    reveal(c);
  });
}

/** The panel makes the page area smaller, so bring the circled part back into view. */
function reveal(c) {
  const pageView = viewer.getPageView(c.page - 1);
  if (!pageView) return;
  const { width, height } = pageView.viewport;
  const seen = c.points.map(([x, y]) => pageView.viewport.convertToViewportPoint(x, y));
  const xs = seen.map((p) => p[0] / width), ys = seen.map((p) => p[1] / height);
  const page = pageView.div.getBoundingClientRect(), box = container.getBoundingClientRect();
  const top = page.top + Math.min(...ys) * page.height, bottom = page.top + Math.max(...ys) * page.height;
  const left = page.left + Math.min(...xs) * page.width, right = page.left + Math.max(...xs) * page.width;
  if (top < box.top || bottom > box.bottom) container.scrollBy({ top: (top + bottom) / 2 - (box.top + box.bottom) / 2 });
  if (left < box.left || right > box.right) container.scrollBy({ left: (left + right) / 2 - (box.left + box.right) / 2 });
}

export function close() {
  hush();
  const c = open;
  open = null;
  $("#panel").hidden = true;
  if (c) drawPage(c.page);
}

function errorBox({ code, message }) {
  const box = el("div", { class: "problem", role: "alert" }, el("p", {}, message));
  if (FIX[code] === "settings") box.append(el("button", { class: "button", onclick: hooks.openSettings }, "Open settings"));
  if (FIX[code] === "usage") {
    box.append(el("a", { class: "button", href: "https://chatgpt.com/settings/usage", target: "_blank", rel: "noopener noreferrer" }, "Manage usage"));
  }
  return box;
}

function render() {
  const c = open, busy = live.has(c.id);
  const box = $("#turns");
  box.replaceChildren(...c.turns.map((turn, i) => {
    const last = i === c.turns.length - 1;
    if (turn.role === "user") return el("p", { class: "question", dir: dirOf(turn.label || turn.text) }, turn.label || turn.text);
    const answer = el("div", { class: "answer" });
    renderAnswer(answer, turn.text);
    if (last && busy) answer.classList.add("writing");
    if (last && busy && !turn.text) answer.append(el("p", { class: "quiet", id: "waiting", dir: "ltr" }, waitingText(live.get(c.id))));
    if (turn.stopped) answer.append(el("p", { class: "quiet", dir: "ltr" }, "Stopped."));
    if (turn.error) answer.append(errorBox(turn.error));
    return answer;
  }));
  if (!c.turns.length) box.append(el("p", { class: "quiet" }, "No answer yet. Tap Retry to ask ChatGPT."));
  $("#stop").hidden = !busy;
  $("#send").hidden = busy;
  const answered = c.turns.some((t) => t.role === "assistant" && t.text);
  $("#actions").hidden = busy;
  $("#listen").disabled = busy || !answered;
  for (const button of $("#actions").children) button.hidden = button.id !== "retry" && (!answered || button.dataset.lang === c.lang);
}

/** Puts the newest question at the top, so an answer is read from its beginning and doesn't run away. */
function toLatest() {
  const question = [...$("#turns").querySelectorAll(".question")].at(-1);
  $("#panelBody").scrollTop = question ? question.offsetTop - 10 : 0;
}

/** Runs an update and stays with the newest answer, unless the student scrolled away from it. */
function following(update) {
  const body = $("#panelBody"), atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
  update();
  if (atEnd) toLatest();
}

let streamFrame = 0;
function scheduleStream() {
  streamFrame ||= requestAnimationFrame(() => {
    streamFrame = 0;
    const answer = $("#turns").lastElementChild;
    if (!open || !live.has(open.id) || !answer) return;
    following(() => renderAnswer(answer, open.turns.at(-1).text));
  });
}

for (const [label, text, lang] of Object.values(ACTIONS)) {
  $("#actions").append(el("button", {
    class: "chip", "data-lang": lang,
    onclick: () => {
      if (lang) open.lang = lang;
      ask(open, { label, text });
    },
  }, label));
}
$("#actions").append(el("button", { class: "chip", id: "retry", onclick: () => retry(open) }, "Retry"));
$("#listen").onclick = (e) => {
  if (e.currentTarget.getAttribute("aria-pressed") === "true") hush();
  else speak(open.turns.findLast((t) => t.role === "assistant" && t.text).text);
};
$("#deleteCircle").onclick = () => remove(open);
$("#closePanel").onclick = close;
$("#stop").onclick = () => live.get(open.id)?.abort();

function showCrop(on) {
  $("#cropPreview").hidden = !on;
  $("#cropToggle").setAttribute("aria-expanded", String(on));
  if (on) $("#panelBody").scrollTop = 0;
}
$("#cropToggle").onclick = () => showCrop($("#cropPreview").hidden);
$("#cropPreview").onclick = () => showCrop(false);

function setTextSize(change) {
  const size = Math.min(1.8, Math.max(0.9, Number(localStorage.textSize || 1.15) + change));
  localStorage.textSize = size.toFixed(2);
  $("#panel").style.setProperty("--text", `${localStorage.textSize}rem`);
}
setTextSize(0);
$("#textBigger").onclick = () => setTextSize(0.1);
$("#textSmaller").onclick = () => setTextSize(-0.1);

// Drag the edge between the page and the answer. Each orientation remembers its own size.
const divider = $("#divider"), landscape = matchMedia("(orientation: landscape)");
let grip = 0; // where on the handle it was grabbed

function resize(share) {
  const key = landscape.matches ? "wide" : "tall";
  localStorage[key] = Math.min(0.75, Math.max(0.25, share)).toFixed(3);
  $("#panel").style.setProperty(`--${key}`, localStorage[key]);
}
for (const key of ["wide", "tall"]) if (localStorage[key]) $("#panel").style.setProperty(`--${key}`, localStorage[key]);

const edge = () => { const box = $("#panel").getBoundingClientRect(); return landscape.matches ? box.left : box.top; };
divider.onpointerdown = (e) => {
  grip = (landscape.matches ? e.clientX : e.clientY) - edge();
  divider.setPointerCapture(e.pointerId);
  container.classList.add("resizing"); // the page is drawn again once, at the end
};
divider.onpointermove = (e) => {
  if (!divider.hasPointerCapture(e.pointerId)) return;
  resize(landscape.matches ? 1 - (e.clientX - grip) / innerWidth : 1 - (e.clientY - grip) / innerHeight);
};
divider.onlostpointercapture = () => {
  container.classList.remove("resizing");
  refit();
  if (open) reveal(open);
};
divider.onkeydown = (e) => {
  const step = { ArrowLeft: 0.05, ArrowUp: 0.05, ArrowRight: -0.05, ArrowDown: -0.05 }[e.key];
  if (!step) return;
  e.preventDefault();
  resize(1 - edge() / (landscape.matches ? innerWidth : innerHeight) + step);
};

function sendFollowUp() {
  const text = $("#followUp").value.trim();
  if (!text || live.has(open.id)) return;
  $("#followUp").value = "";
  ask(open, { text });
}
$("#send").onclick = sendFollowUp;
$("#followUp").oninput = (e) => { e.target.dir = dirOf(e.target.value); };
$("#followUp").onkeydown = (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  sendFollowUp();
};

// ---------------------------------------------------------------- markers on the page

export function decorate(number, pageView, ink, strokes, svgEl) {
  for (const c of circles.values()) {
    if (c.page !== number) continue;
    if (c === open) strokes.append(svgEl("path", { d: pathOf(c.points), class: "loop" }));
    const { viewport } = pageView;
    const seen = c.points.map(([x, y]) => viewport.convertToViewportPoint(x, y));
    const corner = viewport.convertToPdfPoint(Math.max(...seen.map((p) => p[0])), Math.min(...seen.map((p) => p[1])));
    const marker = el("button", {
      class: "marker", "aria-label": `Circle ${c.num}`, "aria-pressed": String(c === open), onclick: () => (c === open ? close() : show(c)),
    }, String(c.num));
    place(marker, pageView, ...corner);
    ink.append(marker);
  }
}
