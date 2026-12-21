// Everything the student makes stays here, in this browser's IndexedDB.
const STORES = ["docs", "files", "marks", "circles"];

const ready = new Promise((resolve, reject) => {
  const request = indexedDB.open("circle", 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    db.createObjectStore("docs", { keyPath: "id" });
    db.createObjectStore("files", { keyPath: "id" });
    for (const name of ["marks", "circles"]) db.createObjectStore(name, { keyPath: "id" }).createIndex("doc", "doc");
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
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

export const get = (store, id) => run(store, "readonly", (tx) => tx.objectStore(store).get(id));
export const all = (store) => run(store, "readonly", (tx) => tx.objectStore(store).getAll());
export const ofDoc = (store, doc) => run(store, "readonly", (tx) => tx.objectStore(store).index("doc").getAll(doc));
export const put = (store, value) => run(store, "readwrite", (tx) => void tx.objectStore(store).put(value));
export const del = (store, id) => run(store, "readwrite", (tx) => void tx.objectStore(store).delete(id));

export const change = (store, add, remove) => run(store, "readwrite", (tx) => {
  for (const item of remove) tx.objectStore(store).delete(item.id);
  for (const item of add) tx.objectStore(store).put(item);
});

export const addDoc = (doc, blob) => run(["docs", "files"], "readwrite", (tx) => {
  tx.objectStore("docs").put(doc);
  tx.objectStore("files").put({ id: doc.id, blob });
});

export const removeDoc = (id) => run(STORES, "readwrite", (tx) => {
  tx.objectStore("docs").delete(id);
  tx.objectStore("files").delete(id);
  for (const name of ["marks", "circles"]) {
    tx.objectStore(name).index("doc").openKeyCursor(IDBKeyRange.only(id)).onsuccess = ({ target }) => {
      if (!target.result) return;
      tx.objectStore(name).delete(target.result.primaryKey);
      target.result.continue();
    };
  }
});
