// Reads answers aloud with the tablet's own voice. Only on-device voices are used, so nothing is sent anywhere.
import { $, dirOf, toast } from "./ui.js";

const synth = window.speechSynthesis;
let turn = 0; // grows with every start and stop, so late events of an old reading are ignored
if (!synth) $("#listen").hidden = true;

export function hush() {
  turn++;
  synth?.cancel();
  $("#listen").setAttribute("aria-pressed", "false");
}

const voices = () => new Promise((resolve) => { // Android loads the list only when it is first asked for
  const done = () => resolve(synth.getVoices());
  if (synth.getVoices().length) return done();
  synth.addEventListener("voiceschanged", done, { once: true });
  setTimeout(done, 1500);
});

export async function speak(text) {
  hush();
  const mine = turn;
  $("#listen").setAttribute("aria-pressed", "true");
  const arabic = dirOf(text) === "rtl";
  const voice = (await voices()).find((v) => v.localService && v.lang.toLowerCase().startsWith(arabic ? "ar" : "en"));
  if (mine !== turn) return;
  if (!voice) {
    hush();
    toast(`This tablet has no ${arabic ? "Arabic" : "English"} voice. Search the tablet's Settings for “text-to-speech” and install one.`, 9000);
    return;
  }
  const lines = text.replace(/[*`#]/g, "").split("\n").filter((line) => line.trim());
  lines.forEach((line, i) => {
    const part = Object.assign(new SpeechSynthesisUtterance(line), { voice, lang: voice.lang });
    part.onend = part.onerror = () => { if (mine === turn && i === lines.length - 1) hush(); };
    synth.speak(part);
  });
}
