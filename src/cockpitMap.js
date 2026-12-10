/**
 * trajectories als cockpit-Panel ohne eigene Karte (?nomap=1).
 *
 * Gerechnet wird weiter hier; gezeichnet werden die Läufe in der
 * cockpit-Karte. Übertragung über den Kartenlayer-Kanal (meteokit/layers):
 *
 * - "trajectories": die zuletzt gerechneten Läufe samt Zeitmarken (fertig
 *   formatierte Tooltips/Popups in den hier gewählten Einheiten) und die
 *   eigenen GPX-Tracks. Nach jeder Rechnung, Augen-Klick, GPX- oder
 *   Einheitenwechsel neu.
 * - "trajectories-cursor": die Wegpunktliste der Pfad-Session (GRAMET bzw.
 *   Trajektorienverlauf offen, s. cursorsync.js) – damit die Karte aus der
 *   Zeigerposition die Wegposition `s` bestimmen kann.
 * - Nachricht "cursor" (Panel → Karte, key "trajectories"): Ort und Etikett
 *   der Cursormarke bzw. { off: true }. "cursor-s" (Karte → Panel):
 *   Wegposition unter dem Zeiger (Karte: cursorsync.js).
 *
 * Mit eigener Karte (trajectories allein oder „mit Karte“ im cockpit)
 * passiert hier nichts — sonst zeichnete die cockpit-Karte doppelt.
 */
import { createLayerBus } from "meteokit/layers";

export const NOMAP = typeof document !== "undefined" &&
  document.documentElement.classList.contains("nomap");

export const LAYER_KEY = "trajectories";
export const CURSOR_KEY = "trajectories-cursor";

const rd = (x) => Math.round(x * 1e5) / 1e5;

/**
 * @param {object} o
 * @param {object}   o.cursorSync   Modul cursorsync.js
 * @param {Function} o.buildData    () => {runs, gpx} | null
 * @param {Function} o.pathIsCurrent (path) => boolean (Lauf liegt in den gezeigten Ergebnissen)
 * @param {Function} o.cursorLabel  (at) => string
 */
export function initCockpitMap({ cursorSync, buildData, pathIsCurrent, cursorLabel }) {
  if (!NOMAP) return { publish() {} };
  const bus = createLayerBus({ app: "trajectories" });

  let sentPath = null;
  function publishCursorPath() {
    const path = cursorSync.getPath();
    const cur = path && pathIsCurrent(path) ? path : null;
    if (cur === sentPath) return;
    sentPath = cur;
    bus.publish(CURSOR_KEY, cur ? {
      points: cur.waypoints.map((w) => [rd(w.lat), rd(w.lon)]),
      pos: cur.pos,
    } : null);
  }

  let timer = null;
  function publish() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      bus.publish(LAYER_KEY, buildData());
      publishCursorPath();
    }, 0);
  }

  cursorSync.subscribe(({ at, source }) => {
    publishCursorPath();
    const ok = sentPath && at && Number.isFinite(at.lat) && Number.isFinite(at.lon);
    bus.send("cursor", ok ? {
      key: LAYER_KEY,
      lat: at.lat, lon: at.lon,
      color: sentPath.run?.color || "#ffffff",
      label: cursorLabel(at),
      source,
    } : { key: LAYER_KEY, off: true });
  });

  bus.on("cursor-s", (p) => {
    if (p?.key !== LAYER_KEY || !sentPath) return;
    cursorSync.setCursor(Number.isFinite(p?.s) ? p.s : null, "karte");
  });

  return { publish };
}
