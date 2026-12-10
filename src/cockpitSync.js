/**
 * Kontext-Sync (Stufe 0) mit den anderen Tools unter cockpit.wetterheidi.de.
 * Auf trajectories.wetterheidi.de (und lokal) passiert nichts.
 *
 * - Ort: ein fremder Ort wird zum Startpunkt (ohne automatische Berechnung,
 *   die Trajektorien werden nur als veraltet markiert). Ein hier gesetzter
 *   Startpunkt (Rechtsklick, Long-Press, Ziehen, Suche) wird gemeldet.
 * - Zeit: die Startzeit (#timeslider, Stunden seit Epoche) in beide
 *   Richtungen. Gesendet wird erst nach einer Nutzeraktion, damit das
 *   bloße Öffnen die anderen Tools nicht verstellt. Übernommen wird eine
 *   fremde Zeit nur, solange keine Trajektorien gerechnet sind: danach
 *   bewegt der Zeitregler der cockpit-Karte nur die Zeitmarke auf den
 *   Bahnen, statt die Startzeit zu verstellen.
 * - Pfade (berechnete Trajektorien) kennt Kontext v0 noch nicht.
 */
import { createContextSync, contextFromSearch } from "meteokit/context";
import { bindPrefs, mapModel, setSelect, showModelNote } from "meteokit/prefs";

const round4 = (x) => Math.round(x * 1e4) / 1e4;
const samePoint = (a, b) => !!a && !!b && round4(a.lat) === round4(b.lat) && round4(a.lon) === round4(b.lon);

/**
 * @param {object} o
 * @param {L.Map}    o.map
 * @param {Function} o.getStart  () => {lat, lon} | null
 * @param {Function} o.setStart  (lat, lon) => void
 * @param {Function} [o.hasRuns] () => boolean – Trajektorien gerechnet
 * @returns {{ startSet(lat, lon): void } | null}
 */
export function initCockpitSync({ map, getStart, setStart, hasRuns = () => false }) {
  if (location.hostname !== "cockpit.wetterheidi.de") return null;

  const FOLLOW_KEY = "trajectories-sync";
  let follow = true;
  try { follow = localStorage.getItem(FOLLOW_KEY) !== "off"; } catch { /* egal */ }
  const sync = createContextSync({ app: "trajectories", initial: contextFromSearch(location.search), follow });
  const slider = document.getElementById("timeslider");
  let applying = false;
  let userActed = false;
  for (const ev of ["pointerdown", "keydown"]) {
    document.addEventListener(ev, () => { userActed = true; }, { capture: true });
  }

  function applyRemotePoint(p) {
    if (!p || samePoint(p, getStart())) return;
    applying = true;
    try { setStart(p.lat, p.lon); } finally { applying = false; }
    if (!map.getBounds().contains([p.lat, p.lon])) map.panTo([p.lat, p.lon]);
  }

  // Kontext → Startzeit (volle Stunde, im verfügbaren Bereich)
  function applyRemoteTime(t) {
    if (!t || !slider || hasRuns()) return;
    const want = Math.round(Date.parse(t) / 3600e3);
    const v = Math.min(Math.max(want, +slider.min), +slider.max);
    if (!Number.isFinite(v) || +slider.value === v) return;
    applying = true;
    try {
      slider.value = String(v);
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("change", { bubbles: true }));
    } finally {
      applying = false;
    }
  }

  sync.onChange((ctx, { changed, source }) => {
    if (source !== "local") {
      if (changed.includes("point")) applyRemotePoint(ctx.point);
      if (changed.includes("time")) applyRemoteTime(ctx.time);
    }
    sync.writeUrl();
  });

  // Startzeit → Kontext (Zeitband, Regler, „Jetzt" feuern alle "change")
  slider?.addEventListener("change", () => {
    if (applying || !userActed || !sync.follow) return;
    sync.set({ time: +slider.value * 3600e3 });
  });

  // Schalter „Sync an/aus"
  const btn = document.createElement("button");
  btn.type = "button";
  btn.title = "Startpunkt und Startzeit mit den anderen Tools unter cockpit.wetterheidi.de abgleichen.";
  Object.assign(btn.style, {
    position: "fixed", top: "8px", left: "50%", transform: "translateX(-50%)", zIndex: 2000,
    padding: "4px 12px", borderRadius: "14px", border: "1px solid rgba(255,255,255,.35)",
    background: "rgba(15,25,40,.8)", color: "#fff", font: "600 12px sans-serif", cursor: "pointer",
  });
  const paint = () => {
    btn.textContent = sync.follow ? "⇄ Sync an" : "⇄ Sync aus";
    btn.style.opacity = sync.follow ? "1" : ".55";
  };
  btn.addEventListener("click", () => {
    sync.follow = !sync.follow;
    try { localStorage.setItem(FOLLOW_KEY, sync.follow ? "on" : "off"); } catch { /* egal */ }
    paint();
  });
  document.body.appendChild(btn);
  if (sync.embedded) btn.style.display = "none";   // eingebettet: zentraler Schalter der Hülle
  paint();

  // Start: laufenden Kontext übernehmen (Zeit erst, wenn loadMeta den
  // Reglerbereich gesetzt hat – daher etwas später nochmals)
  const applyCurrent = () => {
    if (!sync.follow) return;
    const c = sync.get();
    applyRemotePoint(c.point);
    applyRemoteTime(c.time);
  };
  setTimeout(applyCurrent, 400);
  setTimeout(applyCurrent, 2500);

  return {
    /** Von setStart() aufgerufen. */
    startSet(lat, lon) {
      if (applying || !userActed || !sync.follow) return;
      if (!samePoint({ lat, lon }, sync.get().point)) sync.set({ point: { lat, lon } });
    },
  };
}

/**
 * Zentrale Einstellungen der cockpit-Hülle (meteokit/prefs): Modell und
 * Einheiten (Höhe, Wind). Nur eingebettet; die eigenen Schalter entfallen.
 * trajectories rechnet in UTC – die Zeitanzeige der Hülle gilt hier nicht.
 */
export function initCockpitPrefs() {
  const el = (id) => document.getElementById(id);
  const MODEL = { icon_d2: "icon_d2", icon_eu: "icon_eu", icon_global: "icon_global" };
  bindPrefs({
    hide: [el("model")?.closest("label"), el("unitheight")?.closest(".grid2")],
    apply(p) {
      setSelect("unitheight", p.unitHeight);
      setSelect("unitwind", p.unitWind);
      const m = mapModel(p.model, MODEL);
      if (m) setSelect("model", m);
      showModelNote(el("startpos")?.closest(".row") ?? el("geocode"), m ? null : p.model, el("model")?.selectedOptions[0]?.textContent);
    },
  });
}
