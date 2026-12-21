// Small DOM helpers and safe text rendering.
export const $ = (selector, root = document) => root.querySelector(selector);

/** el("button", {class: "x", onclick: f}, "text", child) */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) node[key] = value;
    else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value != null) node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

let toastTimer;
export function toast(message, ms = 5000) {
  const box = $("#toast");
  box.textContent = message;
  box.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove("show"), ms);
}

/** Arabic answers contain English terms, so judge by share of letters, not by the first letter. */
export function dirOf(text) {
  const arabic = (text.match(/[\u0600-\u06ff\u0750-\u077f\ufb50-\ufdff\ufe70-\ufeff]/g) || []).length;
  const latin = (text.match(/[a-z]/gi) || []).length;
  return arabic > (arabic + latin) * 0.25 ? "rtl" : "ltr";
}

function inline(parent, text) {
  for (const part of text.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
    if (/^\*\*[^*]+\*\*$/.test(part)) parent.append(el("strong", {}, part.slice(2, -2)));
    else if (/^`[^`]+`$/.test(part)) parent.append(el("code", { dir: "ltr" }, part.slice(1, -1)));
    else if (part) parent.append(part);
  }
}

/** Builds DOM nodes from a tiny Markdown subset. Text is only ever inserted as text, never as HTML. */
export function renderAnswer(box, text) {
  box.replaceChildren();
  box.dir = dirOf(text);
  let list = null;
  for (const line of text.split("\n")) {
    const item = line.match(/^\s*(?:(\d+)[.)]|[-*•])\s+(.*)$/);
    if (item) {
      const tag = item[1] ? "OL" : "UL";
      if (list?.tagName !== tag) box.append(list = el(tag));
      const li = el("li", item[1] ? { value: item[1] } : {});
      inline(li, item[2]);
      list.append(li);
    } else if (line.trim()) {
      const p = el("p");
      inline(p, line.replace(/^#+\s+/, ""));
      box.append(p);
      list = null;
    }
  }
}

/** Encodes at once. canvas.toBlob() waits for an idle moment, which can stall for seconds. */
export async function canvasBlob(canvas, type, quality) {
  const blob = await (await fetch(canvas.toDataURL(type, quality))).blob();
  if (blob.type !== type) throw new Error("The picture could not be created.");
  return blob;
}
