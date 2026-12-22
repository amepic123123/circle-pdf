// Study extras that never contact ChatGPT: flashcards, focus timer and full screen.
import { list, save } from "./circle.js";
import { $, el, renderAnswer, toast } from "./ui.js";

// ---------------------------------------------------------------- flashcards

const DAYS = [1, 3, 7, 14, 30]; // each "I knew it" waits longer before the card returns
const answerOf = (c) => c.turns.find((t) => t.role === "assistant" && t.text)?.text;
const isDue = (c) => !(c.due > Date.now());
let queue = [], picture = "";

function openCards(everything) {
  queue = list().filter((c) => answerOf(c) && (everything || isDue(c)));
  nextCard();
  if (!$("#cards").open) $("#cards").showModal();
}

function nextCard() {
  const [c] = queue, box = $("#card"), buttons = $("#cardButtons");
  const button = (label, onclick, kind = "") => el("button", { class: `button ${kind}`, onclick }, label);
  URL.revokeObjectURL(picture);
  $("#cardCount").textContent = queue.length ? `${queue.length} left` : "";
  if (!c) {
    const any = list().some(answerOf);
    box.replaceChildren(el("p", {}, any ? "All done for now. Cards come back when it's time to see them again."
      : "No cards yet. Every circle that gets an answer becomes a card."));
    buttons.replaceChildren(...(any ? [button("Practise all again", () => openCards(true))] : []));
    return;
  }
  picture = URL.createObjectURL(c.crop);
  box.replaceChildren(el("img", { src: picture, alt: `What you circled on page ${c.page}` }),
    el("p", { class: "quiet" }, `Page ${c.page}. Explain it in your head, then check.`));
  buttons.replaceChildren(button("Show answer", () => {
    const answer = el("div", { class: "answer" });
    renderAnswer(answer, answerOf(c));
    box.lastChild.replaceWith(answer);
    buttons.replaceChildren(button("Again", () => rate(c, false)), button("I knew it", () => rate(c, true), "primary"));
  }, "primary"));
}

function rate(c, known) {
  queue.shift();
  if (!known) {
    Object.assign(c, { step: 0, due: 0 });
    queue.push(c);
  } else if (isDue(c)) { // extra practice doesn't push a card further away
    const step = c.step || 0;
    c.due = new Date().setHours(0, 0, 0, 0) + DAYS[step] * 864e5;
    c.step = Math.min(step + 1, DAYS.length - 1);
  }
  save(c);
  nextCard();
}
$("#openCards").onclick = () => openCards(false);

// ---------------------------------------------------------------- focus timer

const PHASES = {
  focus: { minutes: 25, label: "", over: "25 minutes done. Take a 5-minute break." },
  rest: { minutes: 5, label: "Break ", over: "Break over. Ready for another round?" },
};
let ticking = 0, audio = null, awake = null;

function startTimer(phase, end = Date.now() + PHASES[phase].minutes * 60000) {
  localStorage.timer = JSON.stringify({ phase, end }); // survives a reload
  clearInterval(ticking);
  ticking = setInterval(tick, 500);
  $("#timer").hidden = false;
  stayAwake();
  tick();
}

function stopTimer() {
  clearInterval(ticking);
  ticking = 0;
  delete localStorage.timer;
  $("#timer").hidden = true;
  awake?.release();
  awake = null;
}

function tick() {
  const { phase, end } = JSON.parse(localStorage.timer || "{}");
  if (!phase) return stopTimer(); // stopped in another tab
  const left = Math.ceil((end - Date.now()) / 1000);
  if (left > 0) {
    $("#timer").textContent = `${PHASES[phase].label}${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    return;
  }
  stopTimer();
  toast(PHASES[phase].over, 15000);
  chime();
  if (phase === "focus") startTimer("rest");
}

function chime() {
  if (audio?.state !== "running") return; // browsers allow sound only after a tap
  [660, 880].forEach((pitch, i) => {
    const note = audio.createOscillator(), volume = audio.createGain(), at = audio.currentTime + i * 0.25;
    note.frequency.value = pitch;
    volume.gain.setValueAtTime(0.2, at);
    volume.gain.exponentialRampToValueAtTime(0.001, at + 0.6);
    note.connect(volume).connect(audio.destination);
    note.start(at);
    note.stop(at + 0.6);
  });
}

/** Keeps the screen on while the timer runs. The browser drops this whenever the page is hidden. */
async function stayAwake() {
  if (awake && !awake.released) return;
  const lock = await navigator.wakeLock?.request("screen").catch(() => null);
  if (ticking) awake = lock;
  else lock?.release();
}
addEventListener("visibilitychange", () => { if (!document.hidden && ticking) stayAwake(); });

$("#startTimer").onclick = () => {
  audio ||= new AudioContext();
  audio.resume();
  startTimer("focus");
};
$("#timer").onclick = () => {
  stopTimer();
  toast("Timer stopped.");
};
try {
  const { phase, end } = JSON.parse(localStorage.timer || "{}");
  if (end > Date.now()) startTimer(phase, end);
  else delete localStorage.timer;
} catch {
  delete localStorage.timer;
}

// ---------------------------------------------------------------- full screen

$("#fullScreen").hidden = !document.fullscreenEnabled;
$("#fullScreen").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())
  .catch(() => toast("The browser didn't allow full screen."));
