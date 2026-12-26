// Files, settings, toolbar and navigation.
import * as api from "./api.js";
import * as db from "./db.js";
import * as circle from "./circle.js";
import * as ink from "./ink.js";
import * as reader from "./reader.js";
import * as cloud from "./sync.js";
import "./extras.js";
import { $, canvasBlob, el, icon, toast } from "./ui.js";

const { viewer, bus } = reader;
let doc = null; // the open file's record

for (const button of document.querySelectorAll("[data-icon]")) button.prepend(icon(button.dataset.icon));
addEventListener("save-failed", ({ detail }) => toast(detail?.name === "QuotaExceededError"
  ? "Not saved: the tablet is out of storage. Free some space, then try again."
  : "Not saved: the browser refused to store this. Reload the page and try again.", 9000));

// ---------------------------------------------------------------- dialogs

for (const button of document.querySelectorAll("[data-close]")) {
  button.onclick = () => button.closest("dialog").close(button.dataset.close);
}

function askPassword(wrong) {
  const dialog = $("#passwordDialog"), input = $("#password");
  input.value = "";
  $("#passwordHint").textContent = wrong ? "That password didn't work. Try again." : "";
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => { dialog.onclose = () => resolve(dialog.returnValue === "open" ? input.value : null); });
}
$("#password").onkeydown = (e) => { if (e.key === "Enter") $("#passwordDialog").close("open"); };

// ---------------------------------------------------------------- files

async function showFiles() {
  const docs = (await db.all("docs")).sort((a, b) => b.opened - a.opened);
  $("#recent").hidden = !docs.length;
  for (const img of document.querySelectorAll("#files img")) URL.revokeObjectURL(img.src);
  $("#files").replaceChildren(...docs.map((d) => el("li", {},
    el("button", { class: "file", onclick: () => { location.hash = `read=${d.id}`; } },
      d.thumb ? el("img", { src: URL.createObjectURL(d.thumb), alt: "" }) : el("span", { class: "blank" }),
      el("strong", { dir: "auto" }, d.name),
      el("span", { class: "quiet" }, d.pages ? `Page ${d.view?.page || 1} of ${d.pages}` : "Not opened yet")),
    el("button", { class: "tool", "aria-label": `Remove ${d.name}`, title: "Remove", onclick: () => removeFile(d) }, icon("close")))));
}

async function removeFile(d) {
  if (!confirm(`Remove “${d.name}” from Circle?\n\nIts notes, highlights and saved answers will be deleted on all your devices. The original PDF is not touched.`)) return;
  await db.removeDoc(d.id);
  showFiles();
}

async function openFile(file) {
  const bytes = await file.arrayBuffer();
  if (!new TextDecoder("latin1").decode(bytes.slice(0, 1024)).includes("%PDF-")) {
    throw Object.assign(new Error("not a PDF"), { say: "That file isn't a PDF." });
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (!(await db.get("docs", id))) {
    await db.addDoc({ id, name: file.name.replace(/\.pdf$/i, ""), opened: Date.now(), bookmarks: [], view: null },
      new Blob([bytes], { type: "application/pdf" }));
    navigator.storage?.persist?.(); // asks Chrome not to clear notes when space runs low
  } else if (!(await db.get("files", id))) {
    await db.addFile(id, new Blob([bytes], { type: "application/pdf" })); // known from another device
  }
  location.hash = `read=${id}`;
}

$("#fileInput").onchange = async (e) => {
  const [file] = e.target.files;
  e.target.value = "";
  if (!file) return;
  toast("Opening…", 60000);
  try {
    await openFile(file);
    toast("", 0);
  } catch (error) {
    toast(error.say || "Couldn't open that file. Check that it is downloaded to the tablet and that there is free storage.");
  }
};

async function openDoc(id) {
  if (doc?.id === id) return;
  await closeDoc();
  const record = await db.get("docs", id);
  if (!record) return leave("That file is no longer in Circle. Open it again.");
  let file = await db.get("files", id);
  if (!file) {
    toast("Getting the PDF from the server…", 600000);
    try {
      file = { blob: await api.download(id) };
      db.cacheFile(id, file.blob).catch(() => {});
    } catch (error) {
      return location.hash === `#read=${id}` ? leave(error.message) : undefined;
    }
    toast("", 0);
  }
  if (location.hash !== `#read=${id}` || doc) return; // the student went elsewhere while it loaded
  doc = record;
  $("#library").hidden = true;
  $("#reader").hidden = false;
  $("#loading").hidden = false;
  $("#docName").textContent = document.title = doc.name;
  try {
    await Promise.all([ink.loadMarks(id), circle.loadCircles(id)]);
    const pdf = await reader.openPdf(await file.blob.arrayBuffer(), doc.view, askPassword);
    if (!pdf || doc !== record) return;
    $("#pageCount").textContent = `of ${pdf.numPages}`;
    showPage();
    showBookmarks();
    doc.pages = pdf.numPages;
    doc.opened = Date.now();
    if (!doc.thumb) doc.thumb = await coverOf(pdf).catch(() => null);
    db.put("docs", record).catch(() => {});
  } catch (error) {
    if (doc !== record) return;
    console.error(error);
    leave(error.message === "cancelled" || error.name === "PasswordException" ? "The PDF wasn't opened." : "This PDF is damaged and can't be opened.");
  } finally {
    $("#loading").hidden = true;
  }
}

function leave(message) {
  toast(message);
  location.replace("#");
}

async function coverOf(pdf) {
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale: 360 / page.getViewport({ scale: 1 }).width });
  const canvas = el("canvas", { width: Math.round(viewport.width), height: Math.round(Math.min(viewport.height, 640)) });
  await page.render({ canvas, viewport }).promise;
  return canvasBlob(canvas, "image/jpeg", 0.8);
}

async function closeDoc() {
  if (!doc) return;
  saveView.now();
  doc = null;
  ink.setTool("");
  toggleFind(false);
  $("#side").hidden = true;
  $("#toggleSide").setAttribute("aria-expanded", "false");
  await circle.loadCircles("");
  await ink.loadMarks("");
  await reader.closePdf();
}

const saveView = Object.assign(() => {
  clearTimeout(saveView.timer);
  saveView.timer = setTimeout(saveView.now, 700);
}, { now: () => {
  clearTimeout(saveView.timer);
  if (doc?.view) db.put("docs", doc).catch(() => {});
} });

bus.on("updateviewarea", ({ location: at }) => {
  if (!doc || !viewer.pdfDocument) return;
  doc.view = { page: at.pageNumber, left: at.left, top: at.top, rotation: viewer.pagesRotation, scale: viewer.currentScaleValue };
  saveView();
});
addEventListener("visibilitychange", () => { if (document.hidden) saveView.now(); });

// ---------------------------------------------------------------- navigation. The Android back button closes the file.

async function route() {
  if (location.hash.startsWith("#setup=") || !localStorage.token) return askLogin();
  const hash = location.hash.slice(1);
  if (hash.startsWith("connected") || hash.startsWith("sign-in-error=")) {
    history.replaceState(null, "", sessionStorage.back || "#");
    delete sessionStorage.back;
    await route();
    await openSettings();
    if (hash === "connected-first") $("#welcome").showModal();
    if (hash.startsWith("sign-in-error=")) toast(decodeURIComponent(hash.slice(14)), 9000);
    return;
  }
  if (hash.startsWith("read=")) return openDoc(hash.slice(5));
  await closeDoc();
  document.title = "Circle";
  $("#reader").hidden = true;
  $("#library").hidden = false;
  await showFiles();
}
addEventListener("hashchange", route);

// ---------------------------------------------------------------- login and sync

let setupKey = "";

function askLogin() {
  if (location.hash.startsWith("#setup=")) {
    setupKey = location.hash.slice(7);
    history.replaceState(null, "", "#");
  }
  $("#loginTitle").textContent = setupKey ? "Choose a password for Circle" : "Log in to Circle";
  $("#loginHint").textContent = setupKey ? "At least 10 characters. You'll use it on all your devices." : "Use the password you chose when you set up Circle.";
  $("#loginPassword").autocomplete = setupKey ? "new-password" : "current-password";
  $("#loginButton").textContent = setupKey ? "Save password" : "Log in";
  if ($("#login").open) return;
  $("#login").showModal();
  // Android may not open its keyboard for a box that was selected before the tap.
  if (matchMedia("(pointer: fine)").matches) $("#loginPassword").focus();
}
// Also a way around tablets whose special keyboard for passwords doesn't open.
$("#showPassword").onchange = (e) => { $("#loginPassword").type = e.target.checked ? "text" : "password"; };
$("#login").onclose = () => { if (!localStorage.token) askLogin(); }; // Escape doesn't skip it
addEventListener("logged-out", askLogin);

$("#loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const password = $("#loginPassword").value;
  $("#loginButton").disabled = true;
  $("#loginProblem").hidden = true;
  try {
    const { token } = await (setupKey ? api.post("/api/setup", { key: setupKey, password }) : api.post("/api/login", { password }));
    localStorage.token = token;
    setupKey = "";
    $("#loginForm").reset();
    $("#loginPassword").type = "password";
    $("#login").close();
    start();
  } catch (error) {
    if (error.code === "setup_done") { setupKey = ""; askLogin(); }
    $("#loginProblem").textContent = error.message;
    $("#loginProblem").hidden = false;
  }
  $("#loginButton").disabled = false;
};

addEventListener("received", async ({ detail: changed }) => {
  if (!doc) return $("#library").hidden || showFiles();
  if (!changed.has(doc.id)) return;
  const open = doc, saved = await db.get("docs", open.id);
  if (doc !== open) return;
  if (!saved) {
    doc.view = null; // so closing it doesn't save it again
    return leave("This file was removed on another device.");
  }
  doc.bookmarks = saved.bookmarks;
  showPage();
  showBookmarks();
  // shortcut: an open file doesn't redraw by itself, worth changing if two devices are often used at once
  toast("This file changed on another device. Go back and open it again to see the changes.", 9000);
});
addEventListener("too-large", async ({ detail: id }) => toast(`“${(await db.get("docs", id))?.name}” is over 100 MB, too large to send through Cloudflare. `
  + "Its notes still sync. Open the same PDF on your other device to see them there.", 12000));

async function showSync() {
  const waiting = (await db.all("outbox")).length;
  $("#syncState").textContent = cloud.problem ? `${waiting ? `${waiting} changes are only on this device so far. ` : ""}${cloud.problem}`
    : waiting ? "Saving to the server…" : "Everything is saved on the server.";
}
addEventListener("synced", () => { if ($("#settings").open) showSync(); });

async function showDevices() {
  showSync();
  try {
    const { devices } = await api.get("/api/devices");
    $("#devices").replaceChildren(...devices.map((d) => el("li", {},
      el("span", {}, d.this ? `${d.name} (this device)` : d.name, el("small", { class: "quiet" }, ` last used ${new Date(d.seen * 1000).toLocaleString()}`)),
      el("button", { class: "button", onclick: () => logOut(d) }, "Log out"))));
  } catch {
    $("#devices").replaceChildren();
  }
}

async function logOut(device) {
  try {
    if (device.this) {
      saveView.now();
      await cloud.sync(); // may be one that started before the last change
      await cloud.sync();
      const waiting = (await db.all("outbox")).length;
      if (!confirm(waiting ? `${waiting} changes are not on the server yet and will be LOST. Log out anyway?`
        : "Log out? Circle's files are removed from this browser. They stay on the server.")) return;
    }
    await api.post("/api/devices/remove", { id: device.id });
    if (!device.this) return showDevices();
    doc = null; // so nothing is saved again
    delete localStorage.token;
    await db.wipe();
    location.replace("/");
  } catch (error) {
    toast(error.message);
  }
}

// ---------------------------------------------------------------- top bar

$("#back").onclick = () => { location.hash = ""; };
$("#zoomIn").onclick = () => reader.zoomBy(1.2);
$("#zoomOut").onclick = () => reader.zoomBy(1 / 1.2);
$("#fit").onclick = reader.fitWidth;
$("#rotate").onclick = () => { viewer.pagesRotation = (viewer.pagesRotation + 90) % 360; reader.fitWidth(); };
$("#dark").onclick = () => {
  localStorage.theme = document.documentElement.dataset.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
};
$("#undo").onclick = ink.undoLast;
$("#redo").onclick = ink.redoLast;
for (const button of document.querySelectorAll("#rail [data-tool]")) button.onclick = () => ink.setTool(button.dataset.tool);

const pageInput = $("#pageInput");
$("#pageForm").onsubmit = (e) => {
  e.preventDefault();
  reader.goTo(Number(pageInput.value) || 0);
  pageInput.blur();
};
pageInput.onfocus = () => pageInput.select();
pageInput.onblur = showPage;

function showPage() {
  if (!doc) return;
  if (document.activeElement !== pageInput) pageInput.value = viewer.currentPageNumber;
  $("#bookmark").setAttribute("aria-pressed", String(doc.bookmarks.includes(viewer.currentPageNumber)));
}
bus.on("pagechanging", showPage);

$("#export").onclick = async ({ currentTarget: button }) => {
  button.disabled = true;
  toast("Making a copy…", 60000);
  try {
    const { exportPdf } = await import("./export.js");
    const { blob } = await db.get("files", doc.id);
    const url = URL.createObjectURL(await exportPdf(await blob.arrayBuffer(), ink.allMarks()));
    el("a", { href: url, download: `${doc.name} (with notes).pdf` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast("Saved a copy to your downloads.");
  } catch (error) {
    toast(error.message, 9000);
  }
  button.disabled = false;
};

// ---------------------------------------------------------------- side bar

$("#toggleSide").onclick = () => {
  $("#side").hidden = !$("#side").hidden;
  $("#toggleSide").setAttribute("aria-expanded", String(!$("#side").hidden));
  reader.markThumb();
};
const tabs = [...document.querySelectorAll("[data-tab]")];
for (const tab of tabs) {
  tab.onclick = () => {
    for (const t of tabs) {
      t.setAttribute("aria-selected", String(t === tab));
      $(`#${t.dataset.tab}`).hidden = t !== tab;
    }
    reader.markThumb();
  };
}

$("#bookmark").onclick = () => {
  const page = viewer.currentPageNumber;
  doc.bookmarks = doc.bookmarks.includes(page) ? doc.bookmarks.filter((p) => p !== page) : [...doc.bookmarks, page].sort((a, b) => a - b);
  db.put("docs", doc).catch(() => {});
  showPage();
  showBookmarks();
};

const listOf = (rows, empty) => (rows.length ? el("ul", {}, ...rows.map((r) => el("li", {}, r))) : el("p", { class: "empty" }, empty));

function showBookmarks() {
  $("#bookmarks").replaceChildren(listOf(doc.bookmarks.map((p) => el("button", { class: "row", onclick: () => reader.goTo(p) }, `Page ${p}`)),
    "No bookmarks yet. Tap the bookmark button on a page you want to find again."));
}

function showCircles() {
  $("#circles").replaceChildren(listOf(circle.list().map((c) => el("button", {
    class: "row", onclick: () => { reader.goTo(c.page); circle.show(c); },
  }, `Circle ${c.num}, page ${c.page}`, el("small", { dir: "auto" }, c.turns.find((t) => t.role === "assistant" && t.text)?.text.replace(/[*`]/g, "") || "No answer yet"))),
  "No circles yet. Turn on Circle, then draw around something."));
  refreshStatus().catch(() => {});
}

// ---------------------------------------------------------------- search

function toggleFind(on) {
  $("#findBar").hidden = !on;
  $("#search").setAttribute("aria-expanded", String(on));
  if (on) $("#findInput").focus();
  else reader.closeFind();
}
$("#search").onclick = () => toggleFind($("#findBar").hidden);
$("#findClose").onclick = () => toggleFind(false);
$("#findInput").oninput = (e) => reader.find(e.target.value);
$("#findPrev").onclick = () => reader.find($("#findInput").value, "again", true);
$("#findBar").onsubmit = (e) => { e.preventDefault(); reader.find($("#findInput").value, "again"); };
const showCount = ({ matchesCount: m }) => {
  $("#findCount").textContent = !$("#findInput").value ? "" : m?.total ? `${m.current} of ${m.total}` : "No matches";
};
bus.on("updatefindmatchescount", showCount);
bus.on("updatefindcontrolstate", showCount);

addEventListener("keydown", (e) => {
  if (!doc || document.querySelector("dialog[open]")) return;
  const typing = e.target.matches("input, textarea");
  if (e.ctrlKey && e.key === "f") { e.preventDefault(); toggleFind(true); }
  else if (e.ctrlKey && !typing && e.key === "z") ink.undoLast();
  else if (e.ctrlKey && !typing && e.key === "y") ink.redoLast();
  else if (e.key === "Escape" && !$("#findBar").hidden) toggleFind(false);
});

// ---------------------------------------------------------------- settings

let status = null;

async function refreshStatus() {
  status = await api.get("/api/status");
  $("#counter").textContent = `${status.used} / ${status.limit}`;
  return status;
}

async function openSettings() {
  if (!$("#settings").open) $("#settings").showModal();
  $("#lang").value = localStorage.lang || "ar";
  $("#draw").value = localStorage.draw || "both";
  showDevices();
  try {
    showAccount(await refreshStatus());
  } catch (error) {
    $("#account").replaceChildren(el("p", { class: "problem" }, error.message));
    $("#modelRow").hidden = true;
  }
}
for (const button of document.querySelectorAll('[data-open="settings"]')) {
  button.append(icon("settings"));
  button.onclick = openSettings;
}
circle.setHooks({ openSettings, onChange: showCircles });

async function signIn(options = {}) {
  try {
    const { url } = await api.post("/api/auth/start", options);
    if (location.hash) sessionStorage.back = location.hash;
    saveView.now();
    location.href = url;
  } catch (error) {
    toast(error.message);
  }
}

async function disconnect() {
  try {
    const result = await api.post("/api/auth/disconnect");
    showAccount(result);
    toast(result.revoked ? "ChatGPT is disconnected." : "Disconnected here, but OpenAI didn't confirm it. You can also remove Circle in ChatGPT settings.", 8000);
  } catch (error) {
    toast(error.message);
  }
}

function showAccount(s) {
  const button = (label, onclick, kind = "") => el("button", { class: `button ${kind}`, onclick }, label);
  const box = $("#account");
  $("#limit").value = s.limit;
  $("#speed").value = s.speed;
  $("#usedToday").textContent = `${s.used} of ${s.limit} circles used today. Follow-up questions don't count, but they do use your ChatGPT plan.`;
  $("#modelRow").hidden = true;
  $("#modelHint").textContent = "";
  if (s.plan) {
    box.replaceChildren(el("p", {}, `Connected${s.email ? ` as ${s.email}` : ""}. Using ChatGPT plan.`),
      el("div", { class: "buttons" }, button("Disconnect", disconnect),
        el("a", { class: "button", href: "https://chatgpt.com/settings/usage", target: "_blank", rel: "noopener noreferrer" }, "Manage usage")));
    loadModels();
  } else if (s.connected) {
    box.replaceChildren(el("p", {}, "You're signed in, but Circle isn't allowed to use your ChatGPT plan, so it can't explain anything yet."),
      el("div", { class: "buttons" }, button("Allow plan usage", () => signIn({ consent: true }), "primary"), button("Disconnect", disconnect)));
  } else {
    box.replaceChildren(el("p", {}, "Not connected. Explanations use the ChatGPT plan you already pay for. Reading and notes work without it."),
      button("Continue with ChatGPT", () => signIn(), "chatgpt"),
      ...(s.known ? [button("Use a different account", () => signIn({ new_account: true }))] : []));
  }
}

async function loadModels() {
  const select = $("#model"), hint = $("#modelHint");
  hint.textContent = "Loading models…";
  try {
    const { models, model } = await api.get("/api/models");
    select.replaceChildren(...models.map((m) => el("option", { value: m.slug }, m.images ? m.name : `${m.name} (can't read images)`)));
    $("#modelRow").hidden = false;
    hint.textContent = "";
    const firstUsable = models.find((m) => m.images);
    if (models.some((m) => m.slug === model)) select.value = model;
    else if (!model && firstUsable) { select.value = firstUsable.slug; await chooseModel(); }
    else {
      select.prepend(el("option", { value: "", disabled: true, selected: true }, "Choose a model"));
      if (model) hint.textContent = "The model you used before is no longer available. Choose another one.";
    }
  } catch (error) {
    hint.textContent = error.message;
  }
}

async function chooseModel() {
  try {
    await api.post("/api/settings", { model: $("#model").value });
    $("#modelHint").textContent = $("#model").selectedOptions[0].text.includes("can't read images")
      ? "This model can't see what you circle. Pick another one." : "";
  } catch (error) {
    $("#modelHint").textContent = error.message;
  }
}
$("#model").onchange = chooseModel;
$("#draw").onchange = (e) => ink.setDraw(e.target.value);
$("#lang").onchange = (e) => { localStorage.lang = e.target.value; };
$("#speed").onchange = async (e) => {
  try {
    await api.post("/api/settings", { speed: e.target.value });
    refreshStatus();
  } catch (error) {
    toast(error.message);
    e.target.value = status?.speed ?? "fast";
  }
};
$("#limit").onchange = async (e) => {
  try {
    showAccount(await api.post("/api/settings", { limit: Number(e.target.value) }));
    refreshStatus();
  } catch (error) {
    toast(error.message);
    e.target.value = status?.limit ?? 50;
  }
};

// ---------------------------------------------------------------- start

ink.setHooks({ onCircle: circle.addCircle, decorate: circle.decorate });
function start() {
  route();
  if (!localStorage.token) return;
  refreshStatus().catch(() => { $("#counter").textContent = ""; });
  cloud.sync();
}
start();
