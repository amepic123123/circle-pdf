// This browser's copy of everything the student makes. sync.js keeps it equal to the server's copy.
const STORES = ["docs", "files", "marks", "circles"];
const EVERY = [...STORES, "outbox", "meta"];

const ready = new Promise((resolve, reject) => {
  const request = indexedDB.open("circle", 2);
  request.onupgradeneeded = ({ oldVersion }) => {
    const db = request.result;
    if (oldVersion < 1) {
      db.createObjectStore("docs", { keyPath: "id" });
      db.createObjectStore("files", { keyPath: "id" });
      for (const name of ["marks", "circles"]) db.createObjectStore(name, { keyPath: "id" }).createIndex("doc", "doc");
    }
    db.createObjectStore("outbox", { keyPath: "key" }); // what the server doesn't have yet
    db.createObjectStore("meta", { keyPath: "id" }); // which server, and the last change number seen
  };
  request.onsuccess = () => {
    request.result.onversionchange = () => request.result.close(); // lets a newer Circle in another tab upgrade
    resolve(request.result);
  };
  request.onerror = () => reject(request.error);
  request.onblocked = () => alert("Circle was updated. Close its other tabs to continue.");
});

async function run(stores, mode, work) {
  const db = await ready;
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const request = work(tx);
      tx.oncomplete = () => resolve(request?.result);
      tx.onabort = () => reject(tx.error);
    });
  } catch (error) {
    if (mode === "readwrite") dispatchEvent(new CustomEvent("save-failed", { detail: error }));
    throw error;
  }
}

/** The change and its outbox entry are saved together, so a change can't be forgotten. */
const note = (tx, store, id) => tx.objectStore("outbox").put({ key: `${store}/${id}`, store, id, n: crypto.randomUUID() });
async function edit(stores, work) {
  await run([...stores, "outbox"], "readwrite", (tx) => void work(tx));
  dispatchEvent(new Event("edited"));
}
const store = (tx, name, value) => { tx.objectStore(name).put(value); note(tx, name, value.id); };
const erase = (tx, name, id) => { tx.objectStore(name).delete(id); note(tx, name, id); };

export const get = (name, id) => run(name, "readonly", (tx) => tx.objectStore(name).get(id));
export const all = (name) => run(name, "readonly", (tx) => tx.objectStore(name).getAll());
export const ofDoc = (name, doc) => run(name, "readonly", (tx) => tx.objectStore(name).index("doc").getAll(doc));
export const put = (name, value) => edit([name], (tx) => store(tx, name, value));
export const del = (name, id) => edit([name], (tx) => erase(tx, name, id));

export const change = (name, add, remove) => edit([name], (tx) => {
  for (const item of remove) erase(tx, name, item.id);
  for (const item of add) store(tx, name, item);
});

export const addDoc = (doc, blob) => edit(["docs", "files"], (tx) => {
  store(tx, "docs", doc);
  store(tx, "files", { id: doc.id, blob });
});
export const addFile = (id, blob) => edit(["files"], (tx) => store(tx, "files", { id, blob }));

function dropDoc(tx, id) {
  erase(tx, "docs", id);
  tx.objectStore("files").delete(id); // the server removes its own copy with the doc
  tx.objectStore("outbox").delete(`files/${id}`);
  for (const name of ["marks", "circles"]) {
    tx.objectStore(name).index("doc").openKeyCursor(IDBKeyRange.only(id)).onsuccess = ({ target }) => {
      if (!target.result) return;
      erase(tx, name, target.result.primaryKey);
      target.result.continue();
    };
  }
}
export const removeDoc = (id) => edit(STORES, (tx) => dropDoc(tx, id));

// ---------------------------------------------------------------- for sync.js

export const cacheFile = (id, blob) => run("files", "readwrite", (tx) => void tx.objectStore("files").put({ id, blob }));
export const setMeta = (meta) => run("meta", "readwrite", (tx) => void tx.objectStore("meta").put({ id: "sync", ...meta }));
export const wipe = () => run(EVERY, "readwrite", (tx) => { for (const name of EVERY) tx.objectStore(name).clear(); });

/** Drops entries that reached the server, except those changed again meanwhile. */
export const settle = (entries) => run("outbox", "readwrite", (tx) => {
  const outbox = tx.objectStore("outbox");
  for (const { key, n } of entries) {
    outbox.get(key).onsuccess = ({ target }) => { if (target.result?.n === n) outbox.delete(key); };
  }
});

/** A server this browser hasn't synced with: send it everything that is here. */
export const queueEverything = () => run([...STORES, "outbox"], "readwrite", (tx) => {
  for (const name of STORES) {
    tx.objectStore(name).getAllKeys().onsuccess = ({ target }) => { for (const id of target.result) note(tx, name, id); };
  }
});

/** Takes in changes from other devices. Something also changed here wins, because it is sent next. */
export const receive = (items, meta) => run(EVERY, "readwrite", (tx) => {
  tx.objectStore("outbox").getAllKeys().onsuccess = ({ target: { result } }) => {
    const waiting = new Set(result);
    for (const { store: name, id, value } of items) {
      const here = tx.objectStore(name), changedHere = waiting.has(`${name}/${id}`);
      if (name !== "docs") {
        if (!changedHere) value ? here.put(value) : here.delete(id);
        continue;
      }
      here.get(id).onsuccess = ({ target: { result: mine } }) => {
        if (value && mine && changedHere) here.put({ ...mine, bookmarks: [...new Set([...mine.bookmarks, ...value.bookmarks])].sort((a, b) => a - b) });
        else if (value) here.put(value);
        // Reading on after a removal elsewhere must not bring the file back. On a first sync, though, it was opened here on purpose.
        else if (mine && !(changedHere && meta.first)) dropDoc(tx, id);
      };
    }
  };
  tx.objectStore("meta").put({ id: "sync", db: meta.db, seq: meta.seq });
});
