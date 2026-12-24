/**
 * GRAMET, Trajektorienverlauf und 3D-Ansicht als eigene Fenster des cockpit –
 * Panelseite.
 *
 * Gerechnet wird weiter im Panel (?nomap=1). Die Fenster (fenster.html,
 * src/fenster.js) sind eigene iframes ohne Karte und Rechenkern: sie bekommen
 * den gezeigten Lauf (3D: alle Läufe) fertig und zeichnen ihn mit denselben
 * Modulen wie die App (gramet.js, altitudeprofile.js, view3d.js). Aktiv nur,
 * wenn die Hülle ?windows=1 anhängt; sonst öffnen sie wie bisher im Panel.
 *
 * Eigener Kanal (CHANNEL), nur Nachrichten, nichts gehalten:
 * - Fenster → Panel: "hello" {view} (schick mir den Stand), "view" {view, id}
 *   (dieser Lauf steht im Fenster, null = keiner), "bye" {view}, "cursor"
 *   {view, id, s}, "select" {id, value} (Höhe/Methode), "metextras".
 * - Panel → Fenster: "hello?" (Panel neu geladen), "state" (s. `snapshot` in
 *   app.js; null = Panel geschlossen), "cursor" {id, s, source}.
 *
 * Läufe tragen eine Kennung je `r`-Objekt. Daran erkennt das Fenster einen
 * schon geladenen Lauf wieder und holt seine Wettersäulen nicht noch einmal.
 */
import { createLayerBus } from "meteokit/layers";
import { COCKPIT_CHANNEL } from "meteokit/context";
import { waypointsFromRun } from "./pathgeo.js";
import { NOMAP } from "./cockpitMap.js";

export const CHANNEL = "wetterheidi-trajectories";
export const WINDOWED = NOMAP && "BroadcastChannel" in window
  && new URLSearchParams(location.search).has("windows");

const session = Math.random().toString(36).slice(2, 8);
const ids = new WeakMap();
let seq = 0;
function idOf(r) {
  if (!ids.has(r)) ids.set(r, `${session}-${seq++}`);
  return ids.get(r);
}

/** Was ein Fenster vom Lauf braucht – ohne die Leaflet-Layer am Lauf. */
export const runForWindow = ({ r, color, label, method, runSec, heightM, terrain }) =>
  ({ id: idOf(r), r, color, label, method, runSec, heightM, terrain });

/** Daten der 3D-Ansicht (view3dData in app.js), Läufe ebenfalls ohne Layer. */
export const view3dForWindow = ({ runs, ...rest }) => ({
  ...rest,
  runs: runs.map(({ r, color, label, dash }) =>
    ({ id: idOf(r), color, label, dash, r: { points: r.points, markers: r.markers } })),
});

/**
 * @param {object} o
 * @param {object}   o.cursorSync
 * @param {Function} o.snapshot     (views) => Stand für die offenen Fenster (strukturiert klonbar)
 * @param {Function} o.currentRuns  () => gezeigte Läufe
 * @param {Function} o.direction    () => 1 | -1
 * @param {Function} o.onSelect     (id, value) => void
 * @param {Function} o.onMetExtras  () => void
 */
export function initCockpitWindows({ cursorSync, snapshot, currentRuns, direction, onSelect, onMetExtras }) {
  if (!WINDOWED) return { publish() {}, open() {} };
  const bus = createLayerBus({ app: "trajectories", channel: CHANNEL });
  const shell = new BroadcastChannel(COCKPIT_CHANNEL);
  const views = new Map(); // offene Fenster: view → Kennung des gezeigten Laufs | null

  let timer = null;
  function publish() {
    if (timer || !views.size) return;
    timer = setTimeout(() => { timer = null; bus.send("state", snapshot(views)); }, 0);
  }

  // --- Cursor: das Panel vermittelt zwischen Karte (cockpitMap.js) und Fenstern
  const pathId = () => {
    const r = cursorSync.getPath()?.run?.r;
    return r ? idOf(r) : null;
  };
  async function usePath(id) {
    if (id === pathId()) return;
    const run = id && currentRuns().find((x) => idOf(x.r) === id);
    if (!run) return cursorSync.clearPath();
    const dir = direction();
    const { posOfPath } = await import("meteokit/gramet");
    if (![...views.values()].includes(id)) return; // inzwischen zu oder gewechselt
    const waypoints = waypointsFromRun(run, dir);
    cursorSync.setPath({ run, waypoints, pos: posOfPath(waypoints) });
  }
  cursorSync.subscribe(({ s, source }) => {
    if (views.size) bus.send("cursor", { id: pathId(), s, source });
  });

  bus.on("hello", ({ view }) => { views.set(view, views.get(view) ?? null); publish(); });
  bus.on("view", ({ view, id }) => {
    views.set(view, id);
    usePath(id ?? [...views.values()].find(Boolean) ?? null);
  });
  bus.on("bye", ({ view }) => {
    views.delete(view);
    usePath([...views.values()].find(Boolean) ?? null);
  });
  bus.on("cursor", async ({ view, id, s }) => {
    if (s != null) await usePath(id);
    if (s == null || id === pathId()) cursorSync.setCursor(s, view);
  });
  bus.on("select", ({ id, value }) => onSelect(id, value));
  bus.on("metextras", () => onMetExtras());

  addEventListener("pagehide", () => bus.send("state", null));
  bus.send("hello?");

  return {
    publish,
    /** Fenster öffnen bzw. nach vorn holen (Werkzeuge in cockpit/js/tools.js). */
    open(tool) { shell.postMessage({ type: "show", tool }); },
  };
}
