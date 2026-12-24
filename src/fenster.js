/**
 * Fenster des cockpit: GRAMET oder Trajektorienverlauf der aktiven Trajektorie
 * oder 3D-Ansicht aller Läufe (fenster.html?view=gramet|altprofile|view3d). Rechnet keine Trajektorien, sondern
 * zeigt, was das trajectories-Panel schickt – Nachrichten s. cockpitWindows.js.
 */
import { createLayerBus } from "meteokit/layers";
import { CHANNEL } from "./cockpitWindows.js";
import { initThemeToggle } from "./themeToggle.js";
import { setUnits, unitState } from "./units.js";
import * as cursorSync from "./cursorsync.js";

const el = (id) => document.getElementById(id);
const VIEWS = {
  gramet: { title: "Trajektorien-GRAMET", name: "das GRAMET", load: () => import("./gramet.js") },
  altprofile: { title: "Trajektorienverlauf", name: "der Trajektorienverlauf", load: () => import("./altitudeprofile.js") },
  view3d: { title: "Trajektorien 3D", name: "die 3D-Ansicht", load: load3d },
};
const wanted = new URLSearchParams(location.search).get("view");
const VIEW = Object.hasOwn(VIEWS, wanted) ? wanted : "gramet";
const NAME = VIEWS[VIEW].name;
document.title = VIEWS[VIEW].title;

initThemeToggle(null);
const bus = createLayerBus({ app: "trajectories-fenster", channel: CHANNEL });
const modReady = VIEWS[VIEW].load();

/** Cesium (mehrere MB) nur für die 3D-Ansicht: vite.config.js lässt es aus
 *  dieser Seite heraus. Im Build ist es ein globales Skript, im Dev-Betrieb
 *  ein gewöhnlicher Import von view3d.js. */
async function load3d() {
  const base = `${import.meta.env.BASE_URL}cesium/`;
  const css = Object.assign(document.createElement("link"), { rel: "stylesheet", href: `${base}Widgets/widgets.css` });
  document.head.prepend(css);
  if (import.meta.env.PROD) {
    await new Promise((resolve, reject) => {
      document.head.append(Object.assign(document.createElement("script"),
        { src: `${base}Cesium.js`, onload: resolve, onerror: reject }));
    });
  }
  return import("./view3d.js");
}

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
  if (VIEW === "view3d") return apply3d(mod, state);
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

/** 3D-Ansicht: alle Läufe und eigene GPX-Tracks (die auch ohne Lauf). */
async function apply3d(mod, state) {
  const data = state?.view3d;
  if (!data) return showStatus(`Im trajectories-Panel „Trajektorien berechnen“ klicken, dann erscheint hier ${NAME}.`);
  setUnits(state.units);
  el("fenster-status").hidden = true;
  el("v3d-stale").hidden = !state.stale;
  // Nur bei neuem Inhalt zeichnen: das leert die Szene samt offener Infobox
  const { runs, ...rest } = data;
  const key = JSON.stringify([runs.map((r) => [r.id, r.color, r.label, r.dash]), rest, state.units]);
  if (key === shown) return;
  shown = key;
  // Anderer Startort: hinfliegen. Sonst bleibt die eingestellte Kamera.
  const place = JSON.stringify(runs.length ? data.start : data.gpx.map((g) => g.name));
  const fly = el(VIEW).hidden || place !== shownPlace;
  shownPlace = place;
  el(VIEW).hidden = false;
  await (fly ? mod.show(data) : mod.update(data));
}
let shownPlace = "";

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
