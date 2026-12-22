// Talks to Circle's own server on this device. Tokens never come through here.
let session = "";

/** The link from Termux carries a key that lets this browser, and no other app, use the server. */
export function pair() {
  if (!location.hash.startsWith("#key=")) return;
  localStorage.browserKey = location.hash.slice(5);
  session = "";
  history.replaceState(null, "", "#");
}
pair();

async function send(path, options, retry = true) {
  let response;
  try {
    if (!session) {
      const opened = await fetch("/api/session", { headers: { "X-Circle-Key": localStorage.browserKey || "" } });
      const reply = await opened.json();
      if (!opened.ok) throw reply.error;
      session = reply.token;
    }
    response = await fetch(path, { ...options, headers: { "X-Circle-Token": session } });
  } catch (error) {
    if (error.name === "AbortError" || error.code === "not_paired") throw error;
    throw { code: "server_off", message: "Circle's server is not running. Open Termux and run: bash ~/circle/start.sh" };
  }
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({ error: { code: "failed", message: "Something went wrong. Try again." } }));
  if (error.code === "bad_session" && retry) {
    session = ""; // the server restarted, so nothing was sent to ChatGPT yet
    return send(path, options, false);
  }
  throw error;
}

export const get = async (path) => (await send(path, {})).json();
export const post = async (path, body = {}) => (await send(path, { method: "POST", body: JSON.stringify(body) })).json();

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
