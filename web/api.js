// Talks to Circle's own server. ChatGPT tokens never come through here.

async function send(path, options = {}) {
  let response;
  try {
    response = await fetch(path, { ...options, headers: { "X-Circle-Token": localStorage.token || "" } });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw { code: "server_off", message: "Can't reach Circle's server. Check your internet, and that Circle is running (bash start.sh or share.sh)." };
  }
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({ error: { code: "failed", message: "Something went wrong. Try again." } }));
  if (error.code === "not_logged_in") {
    delete localStorage.token;
    dispatchEvent(new Event("logged-out"));
  }
  throw error;
}

export const get = async (path) => (await send(path)).json();
export const post = async (path, body = {}) => (await send(path, { method: "POST", body: JSON.stringify(body) })).json();
export const download = async (id) => new Blob([await (await send(`/api/files/${id}`)).arrayBuffer()], { type: "application/pdf" });
export const upload = (id, blob) => send(`/api/files/${id}`, { method: "PUT", body: blob });

/** Streams an answer. Throws {code, message}, or an AbortError after Stop. */
export async function explain(body, signal, onText) {
  const response = await send("/api/explain", { method: "POST", body: JSON.stringify(body), signal });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (buffer + value).split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if ("text" in event) onText(event.text); // the first one is empty: ChatGPT accepted the request
      if (event.error) throw event.error;
      if (event.done) return;
    }
  }
  throw { code: "interrupted", message: "The connection dropped before the answer finished." };
}
