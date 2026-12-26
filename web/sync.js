// Keeps this browser and the server equal: fetch what changed elsewhere, then send what changed here.
import * as api from "./api.js";
import * as db from "./db.js";

const BATCH = 3_000_000; // characters per request
const TUNNEL_LIMIT = 100_000_000; // Cloudflare refuses larger uploads
let running = null, timer = 0;
export let problem = "";

const toDataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/** Pictures sit directly in a record (thumb, crop), so one level is enough. */
async function pack(value) {
  const out = { ...value };
  for (const [key, v] of Object.entries(out)) if (v instanceof Blob) out[key] = { blob: await toDataUrl(v) };
  return out;
}
async function unpack(value) {
  for (const [key, v] of Object.entries(value || {})) if (v?.blob) value[key] = await (await fetch(v.blob)).blob();
  return value;
}

async function pull() {
  const changed = new Set();
  let { db: server, seq } = (await db.get("meta", "sync")) || { db: "", seq: 0 };
  let first = false;
  for (;;) {
    const reply = await api.get(`/api/sync?since=${seq}`);
    if (reply.db !== server || reply.last < seq) { // a new server, or one restored from an older backup
      await db.queueEverything();
      ({ db: server } = reply);
      seq = 0;
      first = true;
      await db.setMeta({ db: server, seq });
      continue;
    }
    for (const item of reply.items) {
      await unpack(item.value);
      changed.add(item.store === "docs" ? item.id : item.value?.doc);
    }
    if (reply.items.length) await db.receive(reply.items, { db: server, seq: reply.seq, first });
    seq = reply.seq;
    if (seq >= reply.last) break;
  }
  if (changed.size) dispatchEvent(new CustomEvent("received", { detail: changed }));
}

async function push() {
  const outbox = await db.all("outbox");
  let sent = [], changes = [], size = 0;
  const flush = async () => {
    if (!sent.length) return;
    const { before, seq } = await api.post("/api/sync", { changes });
    const meta = await db.get("meta", "sync");
    if (before === meta.seq) await db.setMeta({ ...meta, seq }); // only our own changes: no need to fetch them back
    await db.settle(sent);
    [sent, changes, size] = [[], [], 0];
  };
  for (const entry of outbox.filter((e) => e.store !== "files")) {
    const value = await db.get(entry.store, entry.id);
    const packed = value ? await pack(value) : null;
    const length = JSON.stringify(packed).length;
    if (size + length > BATCH) await flush();
    changes.push({ store: entry.store, id: entry.id, value: packed });
    sent.push(entry);
    size += length;
  }
  await flush();

  const files = outbox.filter((e) => e.store === "files");
  if (!files.length) return;
  const there = new Set((await api.get("/api/files")).files);
  for (const entry of files) {
    const file = await db.get("files", entry.id);
    if (file && !there.has(entry.id)) {
      if (location.protocol === "https:" && file.blob.size > TUNNEL_LIMIT) dispatchEvent(new CustomEvent("too-large", { detail: entry.id }));
      else await api.upload(entry.id, file.blob);
    }
    await db.settle([entry]);
  }
}

export function sync() {
  clearTimeout(timer);
  timer = 0;
  if (!localStorage.token) return Promise.resolve();
  return running ??= (async () => {
    try {
      await pull();
      await push();
      problem = "";
    } catch (error) {
      problem = error.message || "Something went wrong.";
      if (!error.code) console.error(error);
    }
    running = null;
    if (localStorage.token && (await db.all("outbox")).length) soon(problem ? 30000 : 3000);
    dispatchEvent(new Event("synced"));
  })();
}

const soon = (ms = 3000) => { timer ||= setTimeout(sync, ms); };
addEventListener("edited", () => soon());
addEventListener("online", sync);
addEventListener("visibilitychange", () => { sync(); }); // on return, and once more before leaving
