/**
 * Fenster des cockpit: GRAMET oder Trajektorienverlauf der aktiven Trajektorie
 * (fenster.html?view=gramet|altprofile). Rechnet keine Trajektorien, sondern
 * zeigt, was das trajectories-Panel schickt – Nachrichten s. cockpitWindows.js.
 */
import { createLayerBus } from "meteokit/layers";
import { CHANNEL } from "./cockpitWindows.js";
import { initThemeToggle } from "./themeToggle.js";
import { setUnits, unitState } from "./units.js";
import * as cursorSync from "./cursorsync.js";

const el = (id) => document.getElementById(id);
const VIEW = new URLSearchParams(location.search).get("view") === "altprofile" ? "altprofile" : "gramet";
const NAME = VIEW === "gramet" ? "das GRAMET" : "der Trajektorienverlauf";
document.title = VIEW === "gramet" ? "Trajektorien-GRAMET" : "Trajektorienverlauf";

initThemeToggle(null);
const bus = createLayerBus({ app: "trajectories-fenster", channel: CHANNEL });
const modReady = VIEW === "gramet" ? import("./gramet.js") : import("./altitudeprofile.js");

function showStatus(text) {
  el("fenster-status").textContent = text;
  el("fenster-status").hidden = false;
  el(VIEW).hidden = true;
  if (cursorSync.getPath()) cursorSync.clearPath();
  shown = "";
}

// Jede Nachricht bringt neue Objekte; die Zwischenspeicher der Anzeigemodule
// hängen aber am `r`-Objekt. Bekannte Läufe deshalb weiterverwenden.
const known = new Map();
const KEEP = 40;
function reuse(run) {
  const r = known.get(run.id) ?? run.r;
  known.delete(run.id);
  known.set(run.id, r);
  if (known.size > KEEP) known.delete(known.keys().next().value);
  return { ...run, r };
}

let shown = "";      // Schlüssel des gezeigten Inhalts
let unitsKey = "";
let latest = 0;

async function apply(state) {
  const my = ++latest;
  let mod;
  try { mod = await modReady; } catch {
    return showStatus("Es gibt eine neue Version – bitte das cockpit neu laden.");
  }
  if (my !== latest) return; // schon ein neuerer Stand da
  if (!state?.hasRuns) {
    return showStatus(`Im trajectories-Panel „Trajektorien berechnen“ klicken, dann erscheint hier ${NAME}.`);
  }
  const data = state[VIEW];
  if (!data) return showStatus("GRAMET gibt es nur für die ICON-Modelle.");

  setUnits(state.units);
  if (VIEW === "altprofile") {
    fillSelect(el("altprofile-height"), state.heights);
    fillSelect(el("altprofile-method"), state.methods);
    mod.bindControls();
  }
  el("fenster-status").hidden = true;
  const uk = `${unitState.height}|${unitState.wind}`;
  if (uk !== unitsKey) {
    unitsKey = uk;
    mod.syncUnits({ height: unitState.height, wind: unitState.wind });
  }
  mod.setStale(state.stale);

  const { run, ...rest } = data;
  const key = JSON.stringify([run.id, run.color, run.label, rest]);
  if (key === shown) return;
  shown = key;
  const next = { ...rest, run: reuse(run) };
  if (el(VIEW).hidden) await mod.show(next);
  else await mod.update(next);
}

function fillSelect(sel, { options, value, hidden }) {
  sel.hidden = hidden;
  sel.replaceChildren(...options.map((o) => new Option(o.label, o.value)));
  sel.value = value;
}
for (const id of ["altprofile-height", "altprofile-method"]) {
  el(id).addEventListener("change", (e) => bus.send("select", { id, value: e.target.value }));
}
el("altprofile").addEventListener("enablemetextras", () => bus.send("metextras"));

// --- Cursor ------------------------------------------------------------------
let announced = null;
let mine = false;    // der stehende Cursor kommt aus diesem Fenster
cursorSync.subscribe(({ s, source }) => {
  const id = cursorSync.getPath()?.run?.id ?? null;
  if (id !== announced) { announced = id; bus.send("view", { view: VIEW, id }); }
  if (source === VIEW || (s == null && mine)) {
    mine = s != null;
    bus.send("cursor", { view: VIEW, id, s });
  }
});
bus.on("cursor", ({ id, s, source }) => {
  if (source === VIEW) return;
  // Der Zeiger im eigenen Chart hat Vorrang vor dem „weg“ der anderen
  if (s == null && mine) return;
  mine = false;
  cursorSync.setCursor(id === announced ? s : null, source);
});

// --- Panel -------------------------------------------------------------------
bus.on("state", (state) => {
  if (state) return apply(state);
  latest++;
  showStatus("Das trajectories-Panel ist geschlossen. Dort werden die Trajektorien berechnet.");
});
const hello = () => bus.send("hello", { view: VIEW });
bus.on("hello?", hello);
addEventListener("pagehide", () => bus.send("bye", { view: VIEW }));
// Neue Breite: der Verlauf ist reines SVG und muss neu gezeichnet werden
if (VIEW === "altprofile") {
  let t = null;
  addEventListener("resize", () => {
    clearTimeout(t);
    t = setTimeout(async () => (await modReady).syncUnits(), 80);
  });
}
hello();
setTimeout(() => {
  if (!latest) showStatus("Das trajectories-Panel ist nicht geöffnet. Dort werden die Trajektorien berechnet.");
}, 4000);
