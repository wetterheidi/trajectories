import {
  API_BASE, API_BASES, ELEVATION_API_BASES, TRAJECTORY_API, TRAJECTORY_API_BASES, MODELS, isS3Model,
  SERIES_COLORS, DEFAULT_HEIGHTS, HEIGHT_MIN, HEIGHT_MAX, MARKER_INTERVALS, METHODS,
} from "./config.js";
import {
  fetchWithFallback, fetchJsonWithFallback, getApiSources, onApiSourceChange,
} from "meteokit/apifetch";
import { WindField } from "./windfield.js";
import { fetchS3Meta, S3_HOSTS } from "./s3source.js";
import { listRuns, fmtRun } from "./modelruns.js";
import { computeTrajectory } from "./integrator.js";
import { xmlEsc, kmlColor, gpxHeader, gpxTrackColor, kmlCoords } from "./geoexport.js";
import {
  setUnits, unitState, fmtHeight, fmtWind, heightUnit,
  heightToDisplay, heightFromDisplay, heightSliderCfg,
} from "./units.js";
import { initGeocode } from "./geocode.js";
import * as cursorSync from "./cursorsync.js";
import { initGeoman } from "./geoman.js";
import { createTimeline } from "./timeline.js";
import { createAirspaceOverlay } from "meteokit/airspace";
import { sleetMetar } from "meteokit/precipphase";
import { initCockpitSync, initCockpitPrefs } from "./cockpitSync.js";
import { initThemeToggle } from "./themeToggle.js";
import { initCockpitMap } from "./cockpitMap.js";
import { initCockpitWindows, runForWindow, view3dForWindow, WINDOWED } from "./cockpitWindows.js";
import {
  fillMissingMet, markersMissingMet, addMissingStartMarkers, dropIncompleteStartMarkers,
} from "./metfill.js";

// Tag/Nacht (meteokit/theme): eigener Schalter allein, Hülle eingebettet
initThemeToggle(document.getElementById("themetoggle"));

// Konsolen-Monitor: ?debug=1 an der URL oder localStorage.trajDebug = "1".
const DEBUG = new URLSearchParams(location.search).has("debug") ||
  localStorage.getItem("trajDebug") === "1";

// Startpunkt per Verknüpfung aus anderen Apps: ?lat=48.2&lon=16.3 an der URL
// setzt den Startmarker direkt beim Laden (überschreibt den gespeicherten
// Startpunkt, nicht aber sonstige Einstellungen).
const urlParams = new URLSearchParams(location.search);
const URL_START_LAT = parseFloat(urlParams.get("lat"));
const URL_START_LON = parseFloat(urlParams.get("lon"));
const HAS_URL_START = Number.isFinite(URL_START_LAT) && Number.isFinite(URL_START_LON) &&
  Math.abs(URL_START_LAT) <= 90 && Math.abs(URL_START_LON) <= 180;

/* global L */

const el = (id) => document.getElementById(id);
// Auswahl einzelner Modellläufe (s. „Modellläufe“ unten). Hier oben, weil
// apiMode()/isCompareMode() schon beim Modulaufbau gefragt werden.
const runSel = {
  list: null,         // [{sec, endSec}] neuester zuerst, null = nicht geladen
  error: null,
  seq: 0,
  picked: new Map(),  // Initialisierung (s) -> Farbe, fest solange gewählt
};
// Abruf der Modelllauf-Angaben (loadMeta); hier oben, weil setStart() schon beim
// Modulaufbau läuft und einen ausstehenden Wiederholungsversuch vorzieht.
let metaSeq = 0;
let metaTimer = null;
let metaDelayS = 10;
let metaError = ""; // gezeigte Meldung, damit nur sie wieder gelöscht wird
// cockpit-Panel ohne Karte: Veröffentlichen an die cockpit-Karte (s. unten)
let cockpitMap = { publish() {} };
// GRAMET und Trajektorienverlauf als eigene Fenster des cockpit (s. unten)
let cockpitWindows = { publish() {}, open() {} };

// Maximale Trajektoriendauer je Rechenmodus. Die Browser-Berechnung fragt das
// Windfeld direkt über die Live-API ab (wie dronecast) und reicht damit so
// weit wie das gewählte Modell selbst rechnet (MODELS[...].maxForecastH,
// z. B. 48 h bei ICON-D2, 120 h bei ICON-EU, 174 h bei ICON Global); der API-Request-Modus rechnet
// serverseitig über einen separat gepflegten .om-Mirror
// (TRAJECTORIES_OM_ROOT) mit kürzerem Retention-Fenster und bleibt daher
// unabhängig vom Modell enger begrenzt.
const MAX_DURATION_API_H = 72;
function maxDurationH() {
  return apiMode() ? MAX_DURATION_API_H : MODELS[el("model").value].maxForecastH;
}
// Rechnet der Trajektorien-Dienst? Er kennt keine Einzelläufe und keine
// S3-Modelle (ECMWF, GFS) -- dann rechnet der Browser (der Schalter bleibt stehen).
function apiMode() {
  return el("useapi").checked && !runSel.picked.size && !isS3Model(el("model").value);
}
// Das Zeitband (src/timeline.js) wird erst nach dem Wiederherstellen der
// Einstellungen gebaut; bis dahin laufen die Auffrischungen ins Leere.
let timeline = null;

function syncDurationBounds() {
  const max = maxDurationH();
  const input = el("duration");
  input.max = String(max);
  if (+input.value > max) input.value = String(max);
  timeline?.refresh();
}

// --- Einstellungen in localStorage ------------------------------------------
const STORAGE_KEY = "trajectories.settings.v1";

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    return {};
  }
}

const saved = loadSettings();
setUnits(saved.units || {});
let settingsReady = false; // erst nach vollständiger Wiederherstellung speichern

function persist() {
  if (!settingsReady) return;
  const s = {
    model: el("model").value,
    refmode: el("refmode").value,
    markerIntervalSec: +el("markerint").value || 600,
    duration: +el("duration").value || 12,
    direction: el("direction").value,
    heights: [...heightColors].map(([m, color]) => ({ m, color })),
    activeHeight,
    barMax,
    pastDays,
    start: state.start,
    view: { center: map.getCenter(), zoom: map.getZoom() },
    baseLayer: activeBaseLayer,
    airspace: map.hasLayer(airspaceLayer),
    worldAirspace: map.hasLayer(worldAirspace.group),
    units: { ...unitState },
    liveMode: el("livemode").checked,
    methods: selectedMethods(),
    metExtras: el("metextras").checked,
    useApiV2: el("useapi").checked,
    expert: el("expertmode").checked,
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* Speichern ist Komfort, nie Fehlerquelle */
  }
}

const map = L.map("map", {
  center: HAS_URL_START
    ? [URL_START_LAT, URL_START_LON]
    : saved.view?.center ? [saved.view.center.lat, saved.view.center.lng] : [50.5, 10.5],
  zoom: HAS_URL_START ? Math.max(saved.view?.zoom ?? 6, 11) : saved.view?.zoom ?? 6,
});
map.on("moveend", () => persist());

// Basiskarten: OSM und Esri-Hybrid (Satellitenbild + Beschriftung), wie in
// DZMaster. Die Wahl wird mitgespeichert.
const baseLayers = {
  "OpenStreetMap": L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    subdomains: ["a", "b", "c"],
  }),
  "Esri Satellit (hybrid)": L.layerGroup([
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19,
    }),
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19,
      pane: "overlayPane",
      zIndex: 2,
    }),
  ], {
    attribution: "© Esri, USDA, USGS © OpenStreetMap contributors, and the GIS user community",
  }),
};
let activeBaseLayer = baseLayers[saved.baseLayer] ? saved.baseLayer : "OpenStreetMap";
baseLayers[activeBaseLayer].addTo(map);

// Lufträume-Overlay (openflightmaps), wie in DZMaster.
const airspaceLayer = L.tileLayer("https://nwy-tiles-api.prod.newaydata.com/tiles/{z}/{x}/{y}.png?path=latest/aero/latest", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openflightmaps.org">openflightmaps.org</a>',
  opacity: 0.8,
  zIndex: 2,
  updateWhenIdle: true,
  keepBuffer: 2,
  subdomains: ["a", "b", "c"],
});
// Lufträume weltweit (openAIP über meteokit/airspace) — eigener Cache-Server
// statt Live-API (deren bbox-Abfrage ist laut eigener Doku "mainly intended
// for export use-cases", nicht für Viewport-Live-Abfragen; s.
// meteokit/tools/airspace-cache/README.md für den Hintergrund). Neu für
// trajectories -- bisher gab es hier nur den einfachen Tile-Layer oben.
const worldAirspace = createAirspaceOverlay(L);

const overlayLayers = { "Lufträume": airspaceLayer, "Lufträume weltweit (openAIP)": worldAirspace.group };
if (saved.airspace) airspaceLayer.addTo(map);
if (saved.worldAirspace) worldAirspace.group.addTo(map);

L.control.layers(baseLayers, overlayLayers, { position: "topleft" }).addTo(map);
map.on("baselayerchange", (e) => {
  activeBaseLayer = e.name;
  persist();
});
map.on("overlayadd overlayremove", (e) => {
  if (e.layer === airspaceLayer) persist();
  if (e.layer === worldAirspace.group) {
    if (e.type === "overlayadd") worldAirspace.attach(map);
    else worldAirspace.detach(map);
    persist();
  }
});
if (saved.worldAirspace) worldAirspace.attach(map);

// Geoman-Zeichenwerkzeug (Marker/Linie/Kreis, Peilung/Radius-Labels).
initGeoman(map);

// --- Panel unten links: Koordinaten + Geländehöhe am Mauszeiger -------------
// Höhe kommt aus derselben DEM90-Route wie die Startpunkt-Geländehöhe
// (fetchStartElevation), hier aber ohne Modellbezug -- reines DEM, unabhängig
// vom gewählten Modell. Cache rastert auf ca. 100 m, damit ein langsam
// wanderender Zeiger nicht bei jedem Pixel neu abfragt.
const cursorReadout = el("cursor-readout");
const cursorElevationCache = new Map(); // "lat,lon" (3 Dezimalstellen) -> Höhe(m) | null
let cursorReadoutSeq = 0;

function cursorElevationKey(lat, lon) {
  return `${lat.toFixed(3)},${lon.toFixed(3)}`;
}

function renderCursorReadout(lat, lon, elev) {
  const elevTxt = Number.isFinite(elev) ? `${Math.round(elev)} m` : "…";
  cursorReadout.textContent = `${lat.toFixed(5)}°, ${lon.toFixed(5)}° · ${elevTxt} NN`;
}

const fetchCursorElevation = debounce(async (lat, lon) => {
  const key = cursorElevationKey(lat, lon);
  if (cursorElevationCache.has(key)) return;
  const seq = ++cursorReadoutSeq;
  try {
    const params = new URLSearchParams({ latitude: lat.toFixed(5), longitude: lon.toFixed(5) });
    const first = (x) => (Array.isArray(x.elevation) ? x.elevation[0] : x.elevation);
    const d = await fetchJsonWithFallback(ELEVATION_API_BASES, `/v1/elevation?${params}`, {
      sourceKey: "elevation", validate: (x) => Number.isFinite(first(x)),
    });
    const elev = first(d);
    cursorElevationCache.set(key, Number.isFinite(elev) ? elev : null);
  } catch {
    // Geländehöhe ist Komfort -- bei Fehler bleibt nur die Koordinate stehen.
  }
  if (seq === cursorReadoutSeq) renderCursorReadout(lat, lon, cursorElevationCache.get(key));
}, 250);

map.on("mousemove", (e) => {
  const { lat, lng } = e.latlng;
  cursorReadout.hidden = false;
  renderCursorReadout(lat, lng, cursorElevationCache.get(cursorElevationKey(lat, lng)));
  fetchCursorElevation(lat, lng);
});
map.on("mouseout", () => { cursorReadout.hidden = true; });

// Eigene Pane für Trajektorien, oberhalb der Standard-overlayPane (400), in
// der Geoman seine Formen (Kreis/Linie) zeichnet. So bleiben Trajektorien
// klick-/hoverbar, auch wenn ein Geoman-Kreis über ihnen liegt.
map.createPane("trajPane");
map.getPane("trajPane").style.zIndex = 450;

// Kontext-Sync mit cockpit.wetterheidi.de (null außerhalb davon), s. Dateiende
let cockpit = null;

const state = {
  start: null,
  meta: null, // {t0, t1} Epochensekunden des verfügbaren Zeitraums
  // Live-Modus: die „gepinnten" (inaktiven) Trajektorien bleiben stehen,
  // während nur die aktive Linie live neu gezeichnet wird. pinLayers wird
  // zuerst zur Karte gefügt, damit die aktive Linie (layers) darüber liegt.
  pinLayers: L.layerGroup().addTo(map),
  layers: L.layerGroup().addTo(map),
  pinRuns: new Map(), // Höhe(m) -> berechneter Run, damit Pins beim Scrubben nicht neu rechnen
  pinKey: "",         // Satz der aktuell gezeichneten Pin-Höhen (für „nur bei Änderung neu zeichnen")
  runCache: null,     // { pinSig, map }: berechnete Läufe über volle Neuberechnungen hinweg (s. runTrajectories)
  startMarker: null,
  running: false,
  uploadLayers: L.featureGroup().addTo(map), // eigene GPX-Tracks, unabhängig von berechneten Trajektorien
  uploads: new Map(), // id -> { name, color, layer, count }
};

// --- Höhen-Auswahl: Höhenbalken mit anklickbaren Punkten --------------------
// Map Höhe(m) -> Farbe. Eine Höhe behält ihre Farbe, solange sie am Balken
// ist; beim Entfernen wird der Farb-Slot wieder frei. `activeHeight` ist der
// hervorgehobene Punkt — er entscheidet beim Methodenvergleich, an welcher
// Höhe verglichen wird.
const heightColors = new Map();
let activeHeight = null;
// Methodenvergleich: manuelle Auswahl im Trajektorienverlauf-Panel, wenn an
// der aktiven Höhe mehrere Methoden vorliegen (s. `syncAltProfileMethodSelect()`
// weiter unten). `null` = automatische Priorität wie bisher (METHODS-Reihenfolge).
let altProfileMethodOverride = null;
const bar = el("heightbar");

// Lazy geladene GRAMET-/Vertikalprofil-Module (s. ganz unten). Hier oben
// deklariert, weil `updateHeightContext()` schon während des Modul-Aufbaus
// läuft und die Werte abfragt — eine Deklaration erst am Verwendungsort läge
// dann noch in der temporalen Todeszone.
let grametMod = null;
let altProfileMod = null;

// --- „Veraltet“: Anzeigen passen nicht mehr zu den Einstellungen ------------
// Karte, Ergebnisliste, Querschnitt, 3D-Ansicht und GRAMET zeigen immer den
// ZULETZT GERECHNETEN Lauf — eine Parameteränderung allein rechnet nicht neu.
// Statt eine dieser Anzeigen wegzunehmen (das erklärt nichts und nähme dem
// Nutzer den Kontext, während die übrigen genauso alt weiterlaufen), wird der
// Zustand sichtbar gemacht: Berechnen-Knopf als Handlungsaufforderung, offene
// Overlays mit Hinweis. Nichts verschwindet, aber nichts täuscht Aktualität
// vor.
// Dasselbe gilt nach einer gescheiterten oder abgebrochenen Berechnung: der
// vorige Lauf bleibt überall stehen, auch in Karte und Ergebnisliste.
let stale = false;
// Zählt pfadbestimmende Änderungen: ändert sich während einer Berechnung etwas,
// ist deren Ergebnis beim Eintreffen schon veraltet (s. clearStale).
let changeSeq = 0;

function paintRunButton() {
  el("run").classList.toggle("stale", stale);
  el("run").textContent = state.running ? "Abbrechen"
    : stale ? "Trajektorien neu berechnen" : "Trajektorien berechnen";
}

function applyStale() {
  paintRunButton();
  const last = state.lastRuns;
  const p0 = last?.runs?.[0]?.r.points[0];
  el("results-stale").hidden = !stale || !p0;
  if (p0) {
    el("results-stale").textContent =
      `Zeigt den vorigen Lauf: ${p0.lat.toFixed(3)}°N ${p0.lon.toFixed(3)}°E, ${fmtTime(last.t0Ms)}`;
  }
  el("download").textContent = stale && p0 ? "Vorigen Lauf herunterladen" : "Herunterladen";
  el("altprofile-stale").hidden = !stale;
  el("v3d-stale").hidden = !stale;
  grametMod?.setStale(stale);
  altProfileMod?.setStale(stale);
  cockpitWindows.publish();
}

function markStale() {
  changeSeq++;
  // Vor dem ersten Lauf gibt es nichts, was veralten könnte.
  if (stale || !state.lastRuns) return;
  stale = true;
  applyStale();
}

/** Für Änderungen am Höhenbalken: im Live-Modus rechnet `maybeLive()` sie
 *  ohnehin sofort nach, der Hinweis würde nur kurz aufblitzen. */
function markStaleUnlessLive() {
  if (!el("livemode").checked) markStale();
}

/** Neuer Lauf liegt vor. `seq`: Stand von changeSeq beim Start der Rechnung. */
function clearStale(seq) {
  const next = seq !== changeSeq;
  if (!stale && !next) return;
  stale = next;
  applyStale();
}

/** Berechnung gescheitert oder abgebrochen: der vorige Lauf steht noch. Im
 *  Live-Modus gab es für Höhenänderungen bisher keinen Hinweis. */
function runFailed(msg, isError) {
  const kept = !!state.lastRuns?.runs?.length;
  if (kept && el("livemode").checked) markStale();
  setStatus(kept ? `${msg} Der vorige Lauf bleibt stehen.` : msg, isError);
}

/** Fehlertext für die Anzeige: Netzwerk- und JSON-Fehler formuliert jeder
 *  Browser anders und englisch. */
function errText(err) {
  const m = err?.message || String(err);
  if (/failed to fetch|load failed|networkerror/i.test(m)) return "keine Verbindung zum Server";
  if (err instanceof SyntaxError) return "ungültige Antwort vom Server";
  return m;
}

// Oberes Ende der Höhenbalken-Skala, in den Einstellungen wählbar (Default
// 6 km). HEIGHT_MAX bleibt die absolute Obergrenze für diese Auswahl.
const BAR_MAX_OPTIONS = [3000, 4000, 5000, 6000, 8000, 10000];
let barMax = BAR_MAX_OPTIONS.includes(saved.barMax) ? saved.barMax : 6000;

// Rückblick des Zeitschiebers in Tagen vor dem letzten Modelllauf, in den
// Einstellungen wählbar. Default bewusst 1 Tag -- der Regelfall ist die
// Vorhersage. Obergrenze orientiert sich an der Serverarchivtiefe (Stand
// 2026-09: ca. 9–10 Tage auf beiden Modelllevel-Hosts und im API-Dienst).
const PAST_DAYS_OPTIONS = [1, 2, 3, 5, 7];
let pastDays = PAST_DAYS_OPTIONS.includes(saved.pastDays) ? saved.pastDays : 1;

function addHeight(m) {
  m = Math.round(Math.min(barMax, Math.max(HEIGHT_MIN, m)));
  if (heightColors.has(m)) { activeHeight = m; renderBar(); return true; }
  if (heightColors.size >= SERIES_COLORS.length) {
    setStatus(`Maximal ${SERIES_COLORS.length} Höhen gleichzeitig.`, true);
    return false;
  }
  const used = new Set(heightColors.values());
  heightColors.set(m, SERIES_COLORS.find((c) => !used.has(c)));
  activeHeight = m;
  renderBar();
  persist();
  // Nur der NEUE Punkt macht die Ergebnisse veraltet — der Zweig oben
  // (Höhe war schon am Balken) wechselt bloß die aktive Auswahl.
  markStaleUnlessLive();
  return true;
}

function removeHeight(m) {
  heightColors.delete(m);
  markStaleUnlessLive();
  if (activeHeight === m) {
    const keys = [...heightColors.keys()].sort((a, b) => a - b);
    activeHeight = keys.length ? keys[0] : null;
  }
  renderBar();
  persist();
}

// --- Höhenbalken: Skala, Umrechnung Pixel<->Höhe, Rendern -------------------
// Der Balken bildet 0…barMax mit einer Wurzel-Skala ab (Grund unten, hohe
// Werte oben): der häufig genutzte untere Bereich wird gespreizt, oben wird
// gestaucht. Die beschrifteten Ticks machen die Abstände transparent.
function metersToFrac(m) {
  return Math.sqrt(Math.min(1, Math.max(0, m / barMax)));
}

// Oben und unten einen Rand freilassen, damit die Endbeschriftungen („Grund",
// „10 km") nicht vom overflow:hidden des Lineals angeschnitten werden. Die
// nutzbare Skala liegt so zwischen BAR_PAD und (1 − BAR_PAD) der Balkenhöhe.
const BAR_PAD = 0.05;
function posPct(m) {
  return (BAR_PAD + metersToFrac(m) * (1 - 2 * BAR_PAD)) * 100;
}

// Rastert eine Höhe auf die Schrittweite der aktuellen Einheit und begrenzt
// sie auf den zulässigen Bereich.
function snapMeters(m) {
  const cfg = heightSliderCfg();
  const disp = Math.round(heightToDisplay(m) / cfg.step) * cfg.step;
  const mm = heightFromDisplay(Math.min(Math.max(disp, cfg.min), cfg.inputMax));
  return Math.round(Math.min(barMax, Math.max(HEIGHT_MIN, mm)));
}

function yToMeters(clientY) {
  const r = bar.getBoundingClientRect();
  const raw = Math.min(1, Math.max(0, 1 - (clientY - r.top) / r.height));
  // Rand herausrechnen, dann Wurzel-Skala umkehren.
  const frac = Math.min(1, Math.max(0, (raw - BAR_PAD) / (1 - 2 * BAR_PAD)));
  return snapMeters(frac * frac * barMax);
}

// Gitterlinien passend zu barMax: „Grund" und Maximum immer, dazwischen runde
// Werte mit ~5 Linien Zielabstand. Werte in der Anzeige-Einheit.
function niceStep(maxDisp) {
  const steps = unitState.height === "ft" ? [1000, 2500, 5000, 10000] : [500, 1000, 2000, 2500, 5000];
  const raw = maxDisp / 5;
  return steps.find((s) => raw <= s) ?? steps[steps.length - 1];
}

function tickValues() {
  const maxDisp = Math.round(heightToDisplay(barMax));
  const step = niceStep(maxDisp);
  const ticks = [];
  for (let v = 0; v < maxDisp - step * 0.35; v += step) ticks.push(v);
  ticks.push(maxDisp);
  return ticks;
}

function tickLabel(v) {
  // Der Skalen-Nullpunkt ist bei AGL der Boden, bei AMSL der Meeresspiegel.
  if (v === 0) return el("refmode").value === "amsl" ? "NN" : "Grund";
  const k = Math.round(v / 100) / 10; // Tausender mit einer Nachkommastelle
  return unitState.height === "ft" ? `${k}k ft` : `${k} km`;
}

function renderBar() {
  const live = el("livemode").checked;
  const compare = isCompareMode();
  const cfg = heightSliderCfg();
  const editMax = Math.min(cfg.inputMax, Math.round(heightToDisplay(barMax)));
  const mode = el("refmode").value;
  const elev = state.startElevation;
  let html = "";

  // Modellgelände (nur bei NN-Bezug sinnvoll): schraffierte Fläche vom
  // Meeresspiegel bis zur Geländehöhe, deren Oberkante als „Grund" markiert.
  if (mode === "amsl" && elev != null) {
    const bottom = posPct(0);
    const top = posPct(elev);
    html += `<div class="bar-terrain" style="bottom:${bottom}%;height:${top - bottom}%"></div>` +
      `<div class="bar-groundline" style="bottom:${top}%"></div>` +
      `<div class="bar-ticklabel bar-groundlabel" style="bottom:${top}%">Grund</div>`;
  }

  for (const v of tickValues()) {
    const pos = posPct(heightFromDisplay(v));
    html += `<div class="bar-tick" style="bottom:${pos}%"></div>` +
      `<div class="bar-ticklabel" style="bottom:${pos}%">${tickLabel(v)}</div>`;
  }

  // Im Lineal nur die farbigen Striche (Klick-/Ziehziel), die Beschriftung
  // steht in einer eigenen Spalte rechts daneben. Der aktive Punkt trägt dort
  // ein Editierfeld für den genauen Wert.
  const entries = [...heightColors.entries()].sort((a, b) => a[0] - b[0]);
  let labelHtml = "";
  for (const [m, color] of entries) {
    const pos = posPct(m);
    const isActive = m === activeHeight;
    const dim = compare && !isActive;
    const cls = `${isActive ? " active" : ""}${dim ? " dim" : ""}`;
    html += `<div class="bar-marker${cls}" data-m="${m}" style="bottom:${pos}%">` +
      `<span class="bar-line" style="background:${color}"></span></div>`;
    const value = isActive
      ? `<input type="number" class="bar-edit mono" value="${Math.round(heightToDisplay(m))}" ` +
        `min="${cfg.min}" max="${editMax}" step="${cfg.step}">` +
        `<span class="bar-unit hint">${heightUnit()}</span>`
      : `<span class="bar-label mono">${fmtHeight(m)}</span>`;
    labelHtml += `<div class="bar-labelrow${cls}" data-m="${m}" style="bottom:${pos}%">` +
      `<span class="bar-swatch" style="background:${color}"></span>${value}` +
      `<button class="bar-rm" data-m="${m}" title="Entfernen" tabindex="-1">×</button>` +
      `</div>`;
  }
  // Modell-Geländehöhe rechts neben der Grundlinie (bei AGL am unteren Rand,
  // bei AMSL an der Geländeoberkante).
  if (elev != null) {
    const groundPos = posPct(mode === "amsl" ? elev : 0);
    labelHtml += `<div class="bar-groundinfo" style="bottom:${groundPos}%">${fmtHeight(elev)} NN</div>`;
  }
  bar.innerHTML = html;
  el("heightbar-labels").innerHTML = labelHtml;

  updateActiveHint();
}

/** Vergleich an einer Höhe: mehrere Methoden oder mehrere Modellläufe. */
function isCompareMode() {
  return selectedMethods().length > 1 || chosenRuns().length > 1;
}

// Hinweis, welcher Punkt beim Methoden-/Laufvergleich verglichen wird.
function updateActiveHint() {
  const hint = el("activehint");
  if (!isCompareMode()) {
    hint.textContent = "";
    hint.classList.remove("accent");
    return;
  }
  hint.textContent = activeHeight != null
    ? `Vergleich bei ${fmtHeight(activeHeight)} — anderen Balkenpunkt anklicken zum Wechseln`
    : "Bitte einen Höhenpunkt für den Vergleich wählen";
  hint.classList.add("accent");
}

// --- Balken-Interaktion: klicken = anlegen/aktivieren, ziehen = verschieben,
// Wert in der aktiven Beschriftung direkt editierbar ------------------------
let drag = null;

// Im Live-Modus zieht jede Änderung der aktiven Höhe eine sofortige
// Neuberechnung nach sich.
function maybeLive() {
  if (el("livemode").checked) liveRunDebounced();
}

// Höhe eines Punkts ändern, ohne einen bereits belegten Wert zu überschreiben.
function moveHeight(fromM, toM) {
  if (toM === fromM || heightColors.has(toM)) return false;
  const color = heightColors.get(fromM);
  heightColors.delete(fromM);
  heightColors.set(toM, color);
  if (activeHeight === fromM) activeHeight = toM;
  markStaleUnlessLive();
  return true;
}

bar.addEventListener("pointerdown", (e) => {
  bar.setPointerCapture(e.pointerId);
  const markerEl = e.target.closest(".bar-marker");
  const m = markerEl ? +markerEl.dataset.m : yToMeters(e.clientY);
  if (markerEl || heightColors.has(m)) {
    activeHeight = m;
    renderBar();
    updateHeightContext();
    drag = { m };
    maybeLive();
    return;
  }
  // Leere Stelle: neuen Punkt anlegen (wird aktiv) und gleich ziehbar machen.
  if (addHeight(m)) { drag = { m }; updateHeightContext(); maybeLive(); }
});

bar.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const m = yToMeters(e.clientY);
  if (!moveHeight(drag.m, m)) return;
  drag.m = m;
  renderBar();
  updateHeightContext();
  maybeLive();
});

bar.addEventListener("pointerup", () => {
  if (drag) persist();
  drag = null;
});

/** Aktive Höhe wechseln — gemeinsamer Pfad für Balken-Klick UND das
 *  Höhen-Auswahlfeld im Vertikalprofil-Kopf (s. `#altprofile-height`). */
function activateHeight(m) {
  if (m === activeHeight) return;
  activeHeight = m;
  altProfileMethodOverride = null; // gilt nur für die vorige Höhe
  renderBar();
  updateHeightContext();
  persist();
  maybeLive();
}

// Beschriftungsspalte: × entfernt den Punkt; Klick auf eine noch nicht aktive
// Zeile aktiviert sie und fokussiert das Editierfeld.
el("heightbar-labels").addEventListener("click", (e) => {
  const rm = e.target.closest(".bar-rm");
  if (rm) { removeHeight(+rm.dataset.m); maybeLive(); return; }
  const row = e.target.closest(".bar-labelrow");
  if (!row) return;
  const m = +row.dataset.m;
  if (m === activeHeight) return; // schon aktiv → nicht neu rendern (Fokus behalten)
  activateHeight(m);
  const edit = el("heightbar-labels").querySelector(".bar-labelrow.active .bar-edit");
  if (edit) { edit.focus(); edit.select(); }
});

/** Höhen-Auswahl im Vertikalprofil-Kopf: Optionsliste + Auswahl mit der
 *  aktiven Höhe synchron halten. Läuft nach jeder Neuberechnung (neue Höhen
 *  möglich) und nach jedem Höhenwechsel (nur der Wert ändert sich). */
function syncAltProfileHeightSelect() {
  const sel = el("altprofile-height");
  const heights = [...new Set((state.altProfile?.runs ?? []).map((r) => r.heightM))].sort((a, b) => a - b);
  const html = heights.map((m) => `<option value="${m}">${fmtHeight(m)}</option>`).join("");
  if (sel.innerHTML !== html) sel.innerHTML = html;
  if (activeHeight != null) sel.value = String(activeHeight);
}
el("altprofile-height").addEventListener("change", (e) => activateHeight(+e.target.value));

// Editierfeld der aktiven Höhe: bei Enter/Verlassen den Wert übernehmen.
el("heightbar-labels").addEventListener("change", (e) => {
  if (!e.target.classList.contains("bar-edit")) return;
  const oldM = +e.target.closest(".bar-labelrow").dataset.m;
  if (moveHeight(oldM, snapMeters(heightFromDisplay(+e.target.value)))) {
    persist();
    maybeLive();
  }
  renderBar(); // Wert normalisieren bzw. bei Kollision zurücksetzen
  updateHeightContext();
});

// Tastatur: aktiven Punkt mit Pfeil hoch/runter um eine Schrittweite bewegen.
bar.addEventListener("keydown", (e) => {
  if (activeHeight == null) return;
  const dir = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
  if (!dir) return;
  e.preventDefault();
  const stepM = heightFromDisplay(heightSliderCfg().step);
  if (moveHeight(activeHeight, snapMeters(activeHeight + dir * stepM))) {
    renderBar();
    updateHeightContext();
    persist();
    maybeLive();
  }
});

// --- Live-Modus: die aktive Höhe rechnet bei jeder Änderung sofort neu -------
// Das Windfeld (samt Punkt-Cache) bleibt zwischen den Läufen erhalten,
// solange Modell, Vertikaloption, Zeit und Richtung gleich bleiben — nach
// der ersten Bewegung rechnet der aktive Punkt dann ohne Netzwerkzugriffe.
let liveDirty = false;

function liveRun() {
  if (!el("livemode").checked || !state.start || !state.meta) return;
  if (state.running) { liveDirty = true; return; }
  runTrajectories();
}

const liveRunDebounced = debounce(liveRun, 200);

function applyModeUI() {
  const live = el("livemode").checked;
  el("heightslabel").innerHTML = live
    ? 'Starthöhen <span class="hint">(Live: aktive Höhe folgt dem Balken)</span>'
    : 'Starthöhen <span class="hint">(max. 8, Balken anklicken)</span>';
  renderBar();
}

el("livemode").addEventListener("change", () => {
  if (el("livemode").checked && el("useapi").checked) {
    el("useapi").checked = false; // Live-Scrub nur mit Browser-Rechnung
    syncDurationBounds();
    syncSliderBounds();
    updateReachHint();
  }
  applyModeUI();
  state.live = null;
  // Beim Verlassen des Live-Modus bleiben alle Trajektorien sichtbar (aktive
  // Linie + Pins). Ein späterer „echter" Lauf zeichnet ohnehin alles neu.
  persist();
  liveRun();
});

// --- Methoden (Berechnungsarten): eine oder mehrere per Häkchen -------------
for (const m of METHODS) {
  const label = document.createElement("label");
  label.dataset.key = m.key;
  label.innerHTML =
    `<input type="checkbox" value="${m.key}" ${m.key === "height" ? "checked" : ""}>` +
    `<span class="chip" style="background:${m.color}"></span>${m.label}`;
  label.querySelector("input").addEventListener("change", () => {
    state.live = null; // andere Methoden brauchen ggf. andere Variablen
    renderBar(); // Ausgrauen/Aktiv-Hinweis hängen am Vergleichsmodus
    updateExpertNote();
    persist();
    markStale();
  });
  el("methodlist").appendChild(label);
}

function selectedMethods() {
  return [...el("methodlist").querySelectorAll("input:checked:not(:disabled)")]
    .map((c) => c.value);
}

// --- Modellläufe: einzelne Läufe statt der aneinandergesetzten jüngsten -----
// Aufgeklappt wird die Liste beim Server erfragt (s. modelruns.js). Ohne
// Häkchen bleibt alles wie gehabt. Mehrere Läufe = Vergleich am aktiven
// Höhenpunkt, die Farbe kodiert dann den Lauf.

/** Deckt der Lauf die gewählte Startzeit ab? "" = ja, sonst der Grund. */
function runGap(run) {
  const t0 = +el("timeslider").value * 3600;
  const back = +el("direction").value === -1;
  if (back ? run.sec >= t0 : run.sec > t0) return "beginnt später";
  if (back ? run.endSec < t0 : run.endSec <= t0) return "endet vorher";
  return "";
}

/** Gewählte Läufe, die die Startzeit abdecken, neuester zuerst. */
function chosenRuns() {
  return (runSel.list || []).filter((x) => runSel.picked.has(x.sec) && !runGap(x));
}

async function loadRuns() {
  const modelKey = el("model").value;
  const seq = ++runSel.seq;
  runSel.list = null;
  runSel.error = null;
  renderRuns();
  let list = null, error = null;
  try {
    list = isS3Model(modelKey) ? [] : await listRuns(modelKey);
  } catch (err) {
    error = errText(err);
  }
  if (seq !== runSel.seq) return; // Modell wurde inzwischen gewechselt
  runSel.list = list;
  runSel.error = error;
  for (const sec of [...runSel.picked.keys()]) {
    if (!list?.some((x) => x.sec === sec)) runSel.picked.delete(sec);
  }
  onRunsChanged();
}

function onRunsChanged() {
  renderRuns();
  renderBar();
  syncDurationBounds();
  syncSliderBounds();
  updateReachHint();
  updateSourceInfo();
}

function renderRuns() {
  const box = el("runlist");
  box.replaceChildren();
  const n = runSel.picked.size;
  el("runscount").textContent = n ? `${n} gewählt` : "";
  el("runsclear").hidden = !n;
  updateExpertNote();
  const note = el("runsnote");
  if (!runSel.list) {
    note.textContent = runSel.error ? `Läufe nicht abrufbar: ${runSel.error}`
      : el("runsbox").open ? "Suche Läufe auf dem Server …" : "";
    return;
  }
  note.textContent = isS3Model(el("model").value) ? "Einzelläufe gibt es nur für die ICON-Modelle."
    : !runSel.list.length ? "Für dieses Modell liegen keine Einzelläufe auf dem Server."
    : n ? "Gerechnet wird im Browser, jeder Lauf nur mit seinen eigenen Daten."
      : "Ohne Auswahl gelten die jüngsten Daten.";
  for (const run of runSel.list) {
    const gap = runGap(run);
    const color = runSel.picked.get(run.sec);
    const row = document.createElement("label");
    row.classList.toggle("off", !!gap);
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = color != null;
    cb.value = String(run.sec);
    cb.disabled = color == null && (!!gap || n >= SERIES_COLORS.length);
    cb.addEventListener("change", () => {
      if (cb.checked) {
        const used = new Set(runSel.picked.values());
        runSel.picked.set(run.sec, SERIES_COLORS.find((c) => !used.has(c)));
      } else {
        runSel.picked.delete(run.sec);
      }
      onRunsChanged();
      markStale();
      box.querySelector(`input[value="${run.sec}"]`)?.focus(); // Liste wurde neu gebaut
    });
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.style.background = color ?? "transparent";
    const name = document.createElement("span");
    name.textContent = fmtRun(run.sec);
    const info = document.createElement("span");
    info.className = "hint";
    info.textContent = gap || `+${Math.round((run.endSec - run.sec) / 3600)} h`;
    info.title = `Daten bis ${fmtTime(run.endSec * 1000)}`;
    row.append(cb, chip, name, info);
    box.append(row);
  }
}

el("runsbox").addEventListener("toggle", () => {
  if (el("runsbox").open) loadRuns(); // Sondierungen sind 10 min gecacht
});
el("runsclear").addEventListener("click", () => {
  runSel.picked.clear();
  onRunsChanged();
  markStale();
});

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

// Gespeicherte Höhenliste wiederherstellen (Farben nur, wenn sie noch zur
// Palette gehören und eindeutig sind — sonst neu zuweisen), sonst Standard.
const savedHeights = Array.isArray(saved.heights) ? saved.heights : null;
if (savedHeights?.length) {
  const validColors = savedHeights.every(({ m, color }, i) =>
    Number.isFinite(m) && SERIES_COLORS.includes(color) &&
    savedHeights.findIndex((h) => h.color === color) === i);
  if (validColors) {
    for (const { m, color } of savedHeights.slice(0, SERIES_COLORS.length)) {
      heightColors.set(Math.round(m), color);
    }
  } else {
    savedHeights.forEach(({ m }) => addHeight(m));
  }
} else {
  DEFAULT_HEIGHTS.forEach(addHeight);
}
// Migration: ohne gespeichertes Lineal-Maximum das kleinste passende wählen,
// damit vorhandene Höhen sichtbar bleiben (aber mindestens den 6-km-Default).
if (!BAR_MAX_OPTIONS.includes(saved.barMax) && heightColors.size) {
  const maxH = Math.max(...heightColors.keys());
  barMax = Math.max(6000, BAR_MAX_OPTIONS.find((v) => v >= maxH) ?? HEIGHT_MAX);
}
// Aktiven Punkt wiederherstellen, sonst den untersten nehmen.
if (Number.isFinite(saved.activeHeight) && heightColors.has(Math.round(saved.activeHeight))) {
  activeHeight = Math.round(saved.activeHeight);
} else if (heightColors.size) {
  activeHeight = [...heightColors.keys()].sort((a, b) => a - b)[0];
}
renderBar();

// --- Markenabstand ----------------------------------------------------------
for (const min of MARKER_INTERVALS) {
  const opt = document.createElement("option");
  opt.value = min * 60;
  opt.textContent = min < 60 ? `${min} min` : `${min / 60} h`;
  if (min * 60 === (saved.markerIntervalSec ?? 600)) opt.selected = true;
  el("markerint").appendChild(opt);
}

// --- Lineal-Maximum (Höhenbalken) -------------------------------------------
for (const v of BAR_MAX_OPTIONS) {
  const opt = document.createElement("option");
  opt.value = v;
  opt.textContent = `${v / 1000} km`;
  if (v === barMax) opt.selected = true;
  el("barmax").appendChild(opt);
}
// --- Rückblick (Zeitschieber-Untergrenze) ------------------------------------
for (const v of PAST_DAYS_OPTIONS) {
  const opt = document.createElement("option");
  opt.value = v;
  opt.textContent = v === 1 ? "1 Tag" : `${v} Tage`;
  if (v === pastDays) opt.selected = true;
  el("pastdays").appendChild(opt);
}
el("pastdays").addEventListener("change", () => {
  pastDays = +el("pastdays").value;
  const prev = el("timeslider").value;
  syncSliderBounds();
  updateReachHint();
  // Nur wenn der Schieber an die neue Kante geklemmt wurde, passt das
  // Ergebnis nicht mehr zur Startzeit.
  if (el("timeslider").value !== prev) markStale();
  persist();
});

el("barmax").addEventListener("change", () => {
  barMax = +el("barmax").value;
  // Höhen oberhalb des neuen Maximums fallen weg.
  for (const m of [...heightColors.keys()]) if (m > barMax) removeHeight(m);
  renderBar();
  updateHeightContext();
  persist();
});

// --- Übrige Einstellungen wiederherstellen und Änderungen speichern ---------
if (MODELS[saved.model]) el("model").value = saved.model;
if (["agl", "amsl"].includes(saved.refmode)) el("refmode").value = saved.refmode;
if (["1", "-1"].includes(saved.direction)) el("direction").value = saved.direction;
if (Number.isFinite(saved.duration)) el("duration").value = saved.duration;
updateDirectionLabels();
// Zeitband über den (jetzt ausgeblendeten) Zeitschieber legen. Es schreibt
// #timeslider, #duration und #direction und feuert deren Ereignisse -- die
// Logik dahinter bleibt davon unberührt.
timeline = createTimeline({
  root: el("timeline"),
  slider: el("timeslider"),
  duration: el("duration"),
  direction: el("direction"),
  maxDurationH,
  fmtTime,
});
for (const id of ["markerint", "direction", "duration"]) {
  el(id).addEventListener("change", persist);
}
el("markerint").addEventListener("change", markStale);

// Modell-Vertikalgeschwindigkeit: je Modell prüfen, ob der Server die
// Variable anbietet, und die 3D-Option entsprechend schalten. Läuft beim
// Start und bei jedem Modellwechsel (Ergebnis wird je Modell gecacht).
let wVarPrefix = null;
const wPrefixByModel = new Map();

async function updateWDetection() {
  const modelKey = el("model").value;
  if (!wPrefixByModel.has(modelKey)) {
    wPrefixByModel.set(modelKey, isS3Model(modelKey) ? (MODELS[modelKey].w ? "vertical_velocity" : null)
      : await WindField.detectWVariable(modelKey));
  }
  wVarPrefix = wPrefixByModel.get(modelKey);
  if (modelKey !== el("model").value) return; // Modell wurde inzwischen gewechselt
  const mLabel = el("methodlist").querySelector('label[data-key="z3d"]');
  if (mLabel) {
    mLabel.querySelector("input").disabled = !wVarPrefix;
    mLabel.classList.toggle("off", !wVarPrefix);
    mLabel.title = wVarPrefix ? "" : "Für dieses Modell gibt es kein w";
  }
}

updateWDetection();
if (HAS_URL_START) {
  setStart(URL_START_LAT, URL_START_LON);
} else if (saved.start && Number.isFinite(saved.start.lat) && Number.isFinite(saved.start.lon)) {
  setStart(saved.start.lat, saved.start.lon);
}

// Einheiten-Auswahl: Balken (samt Editierfeld) und, falls offen, Querschnitt
// in der neuen Einheit neu beschriften.
el("unitheight").value = unitState.height;
el("unitwind").value = unitState.wind;
function onUnitsChange() {
  setUnits({ height: el("unitheight").value, wind: el("unitwind").value });
  renderBar();
  updateHeightContext();
  // Die Komponentenbibliothek führt ihren eigenen Einheiten-Zustand; das
  // Vertikalprofil liest denselben Singleton wie diese Datei und muss nur
  // zum Neuzeichnen angestoßen werden (s. altitudeprofile.js `syncUnits`).
  grametMod?.syncUnits({ height: unitState.height, wind: unitState.wind });
  altProfileMod?.syncUnits();
  cockpitMap.publish();
  syncAltProfileHeightSelect();
  cockpitWindows.publish();
  persist();
}
el("unitheight").addEventListener("change", onUnitsChange);
el("unitwind").addEventListener("change", onUnitsChange);

if (saved.liveMode) el("livemode").checked = true;
if (Array.isArray(saved.methods) && saved.methods.length) {
  for (const c of el("methodlist").querySelectorAll("input")) {
    c.checked = saved.methods.includes(c.value);
  }
} else if (["pressure", "theta"].includes(saved.vmotion)) {
  // Migration: früher gab es statt der Häkchen ein Vertikalbewegungs-Menü.
  for (const c of el("methodlist").querySelectorAll("input")) {
    c.checked = c.value === saved.vmotion;
  }
}
applyModeUI();
renderRuns();

// --- Expertenmodus -----------------------------------------------------------
// Blendet die Bedienelemente aus, die für den Regelfall (eine Berechnungsart,
// Dauer am Zeitband) nicht gebraucht werden. Die Elemente bleiben im DOM und
// behalten ihre Werte -- ausgeblendet heißt nur unsichtbar, nicht inaktiv.
function applyExpertUI() {
  const on = el("expertmode").checked;
  for (const node of document.querySelectorAll("[data-expert]")) node.hidden = !on;
  updateExpertNote();
}

/** Macht im Grundmodus sichtbar, was dort verborgen eingestellt ist -- sonst
 *  rechnete die App stillschweigend mit mehreren Methoden oder einem
 *  bestimmten Modelllauf weiter. */
function updateExpertNote() {
  const note = el("expertnote");
  const extra = selectedMethods().filter((k) => k !== "height");
  const active = [];
  if (extra.length) {
    const names = extra.map((k) => METHODS.find((m) => m.key === k)?.label ?? k);
    active.push(`Zusätzliche Berechnungsarten aktiv: ${names.join(", ")}`);
  }
  if (runSel.picked.size) {
    active.push(`Einzelne Modellläufe gewählt: ${[...runSel.picked.keys()].sort((a, b) => b - a).map(fmtRun).join(", ")}`);
  }
  note.hidden = el("expertmode").checked || !active.length;
  note.textContent = active.length ? `${active.join(". ")} — im Expertenmodus änderbar.` : "";
}

if (saved.expert) el("expertmode").checked = true;
applyExpertUI();
el("expertmode").addEventListener("change", () => {
  applyExpertUI();
  syncAltProfileMethodSelect(); // Methodenauswahl im Panel-Kopf hängt daran
  persist();
});

if (saved.metExtras) el("metextras").checked = true;
// Eigener Speicherschlüssel `useApiV2` statt `useApi`: während der API-
// Dienst gestört war, war die Checkbox gesperrt und hat bei ALLEN Nutzern
// `useApi: false` gespeichert. Der alte Wert wird deshalb ignoriert, damit
// „API abrufen" nach der Wiederinbetriebnahme für alle wieder Default ist.
el("useapi").checked = saved.useApiV2 !== false;
if (el("useapi").checked && el("livemode").checked) {
  el("useapi").checked = false; // Live-Scrub nur mit Browser-Rechnung
}
syncDurationBounds();
el("useapi").addEventListener("change", () => {
  updateSourceInfo();
  if (el("useapi").checked && el("livemode").checked) {
    el("livemode").checked = false;
    state.live = null;
  }
  syncDurationBounds();
  syncSliderBounds();
  updateReachHint();
  persist();
  updateRunButton();
  markStale();
});
el("metextras").addEventListener("change", () => {
  state.live = null; // Zusatzvariablen erfordern einen frischen Daten-Cache
  persist();
  markStale();
});
// Link im Trajektorienverlauf („einschalten und neu berechnen“): danach den
// Verlauf wieder öffnen (die Neuberechnung schließt ihn).
el("altprofile").addEventListener("enablemetextras", async () => {
  if (!el("metextras").checked) {
    el("metextras").checked = true;
    el("metextras").dispatchEvent(new Event("change"));
  }
  if (state.running || el("run").disabled) return;
  await runTrajectories();
  reopenAltProfile();
});

/** Trajektorienverlauf (wieder) öffnen, falls zu und Läufe vorhanden. */
function reopenAltProfile() {
  if (WINDOWED) return; // das Fenster bleibt offen und zieht selbst nach
  if (el("altprofile").hidden && state.altProfile?.runs?.length && !el("altprofilebtn").disabled) {
    el("altprofilebtn").click();
  }
}

updateHeightContext();

settingsReady = true;

// --- Startpunkt per Rechtsklick, Drag oder Long-Press -----------------------
// Bewusst NICHT per einfachem Linksklick, damit man auf der Karte pannen/
// zoomen/klicken kann, ohne den Startmarker versehentlich zu verschieben.
// Rechtsklick setzt/verschiebt in geocode.js (dort auch die Reverse-Geocode-
// Popup-Logik). Hier zusätzlich Long-Press als Touch-Ersatz für Rechtsklick,
// da Leaflet kein verlässliches Long-Press-Event liefert.
(function enableLongPressStart() {
  const container = map.getContainer();
  const HOLD_MS = 500; // Haltedauer bis zum Auslösen
  const MOVE_TOL = 12; // erlaubte Fingerbewegung (px); mehr = Pan/Zoom
  let timer = null, startX = 0, startY = 0;
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };

  container.addEventListener("touchstart", (e) => {
    // Nur Einzelfinger, nicht auf dem (ziehbaren) Marker selbst.
    if (e.touches.length !== 1) { cancel(); return; }
    if (e.target.closest && e.target.closest(".leaflet-marker-icon")) return;
    // Nicht auslösen, während Geoman zeichnet/editiert (Konflikt mit dessen Touch-Handling).
    if (map.pm && (map.pm.globalDrawModeEnabled() || map.pm.globalEditModeEnabled())) return;
    const t = e.touches[0];
    startX = t.clientX; startY = t.clientY;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      const rect = container.getBoundingClientRect();
      const cp = L.point(startX - rect.left, startY - rect.top);
      const ll = map.containerPointToLatLng(cp);
      setStart(ll.lat, ll.lng);
    }, HOLD_MS);
  }, { passive: true });

  container.addEventListener("touchmove", (e) => {
    if (!timer) return;
    const t = e.touches[0];
    if (Math.abs(t.clientX - startX) > MOVE_TOL || Math.abs(t.clientY - startY) > MOVE_TOL) cancel();
  }, { passive: true });

  container.addEventListener("touchend", cancel, { passive: true });
  container.addEventListener("touchcancel", cancel, { passive: true });
})();

function setStart(lat, lon) {
  state.start = { lat, lon };
  el("startpos").textContent = `${lat.toFixed(3)}°N ${lon.toFixed(3)}°E`;
  if (!state.startMarker) {
    state.startMarker = L.marker([lat, lon], { draggable: true, pmIgnore: true }).addTo(map);
    state.startMarker.on("dragend", () => {
      const p = state.startMarker.getLatLng();
      setStart(p.lat, p.lng);
    });
  } else {
    state.startMarker.setLatLng([lat, lon]);
  }
  updateRunButton();
  persist();
  fetchStartElevation();
  markStale();
  retryMeta();
  cockpit?.startSet(lat, lon);
}

const geocode = initGeocode({ map, setStart, debounce, el });

/** Windfeld-Klasse zum Modell; der S3-Weg samt OM-Leser lädt erst bei Bedarf. */
async function windFieldClass(modelKey) {
  return isS3Model(modelKey) ? (await import("./s3field.js")).S3WindField : WindField;
}

// Modell-Geländehöhe am Startort — bewusst aus der Forecast-Antwort des
// gewählten Modells (Modellorographie), damit die Anzeige zu dem passt,
// womit die Trajektorien rechnen.
async function fetchStartElevation() {
  const s = state.start;
  if (!s) return;
  const modelKey = el("model").value;
  const model = MODELS[modelKey];
  state.startElevation = null;
  updateHeightContext();
  renderBar();
  try {
    if (isS3Model(modelKey)) {
      const elev = await new (await windFieldClass(modelKey))(modelKey).terrainAt(s.lat, s.lon);
      if (Number.isFinite(elev) && state.start === s && el("model").value === modelKey) {
        state.startElevation = elev;
        updateHeightContext();
        renderBar();
      }
      return;
    }
    const params = new URLSearchParams({
      latitude: s.lat.toFixed(5),
      longitude: s.lon.toFixed(5),
      hourly: `wind_speed_level${model.nLevels}`,
      models: model.apiModel,
      forecast_days: "1",
    });
    // Liefert die Modell-Gitterhöhe (auf allen Hosts gleich, nicht DEM90).
    const d = await (await fetchWithFallback(API_BASES, `/v1/forecast?${params}`, {
      sourceKey: model.apiModel,
    })).json();
    if (Number.isFinite(d.elevation) && state.start === s) {
      state.startElevation = d.elevation;
      updateHeightContext();
      renderBar(); // Terrain-Schraffur am Balken (NN-Bezug) aktualisieren
    }
  } catch {
    /* Anzeige bleibt leer */
  }
}

/** Macht den Bezug der aktiven Starthöhe sichtbar: Geländehöhe am Start und
 *  die Umrechnung AGL <-> NN für den aktiven Höhenpunkt. */
function updateHeightContext() {
  const mode = el("refmode").value;
  const elev = state.startElevation;
  const hint = el("heighthint");
  hint.classList.remove("error");
  const h = activeHeight;
  if (h == null) { hint.textContent = ""; return; }
  const ref = mode === "agl" ? "über Grund" : "NN";
  const ort = +el("direction").value === -1 ? "am Zielort" : "am Startort";
  if (elev == null) {
    hint.textContent = `Aktiv: ${fmtHeight(h)} ${ref}`;
  } else if (mode === "agl") {
    hint.textContent = `Aktiv: ${fmtHeight(h)} über Grund ≈ ${fmtHeight(h + elev)} NN ${ort}`;
  } else if (h < elev) {
    hint.textContent = `Aktiv: ${fmtHeight(h)} NN liegt ${ort} unter Grund!`;
    hint.classList.add("error");
  } else {
    hint.textContent = `Aktiv: ${fmtHeight(h)} NN ≈ ${fmtHeight(h - elev)} über Grund ${ort}`;
  }
  // Sammelstelle aller Änderungen der aktiven Höhe — ein offenes GRAMET/
  // Vertikalprofil zeigt damit immer den Pfad der gerade aktiven Höhe. Schon
  // geholte Gitter liegen im Modul-Cache, ein Hin-und-Her kostet also kein
  // Netzwerk.
  refreshGramet();
  refreshAltProfile();
  syncAltProfileHeightSelect();
  syncAltProfileMethodSelect();
}

// --- Datenquelle --------------------------------------------------------------
// Zeigt, welcher Host die Modelllevel-Daten des gewählten Modells ZULETZT
// tatsächlich geliefert hat (meteokit/apifetch protokolliert jeden
// erfolgreichen Abruf). Rot mit „⚠ Fallback", sobald nicht der bevorzugte
// Server (API_BASE) liefert; der Tooltip listet alle bisher genutzten Quellen.
const SOURCE_LABELS = {
  elevation: "Geländehöhe (DEM90)", surface: "Oberfläche (GRAMET)", trajectory: "Trajektorien-API",
};
function hostLabel(base) {
  try { return new URL(base).host; } catch { return base; }
}
function updateSourceInfo() {
  const info = el("sourceinfo");
  const s3 = isS3Model(el("model").value);
  el("datasource").textContent = s3
    ? `${MODELS[el("model").value].label} via Open-Meteo (CC BY 4.0)` : "DWD ICON via open-meteo.wetterheidi.de";
  if (s3) {
    info.textContent = " · Server: AWS S3";
    info.classList.remove("fallback");
    info.title = hostLabel(S3_HOSTS[0]);
    return;
  }
  const sources = getApiSources();
  // Mit „API abrufen" rechnet der Trajektorien-Dienst -- dann zählt dessen
  // Host, sonst der Modelllevel-Host der Browser-Rechnung.
  const useApi = apiMode();
  const src = useApi
    ? sources.find((x) => x.key === "trajectory")
    : sources.find((x) => x.key === MODELS[el("model").value]?.apiModel);
  const preferred = useApi ? TRAJECTORY_API : API_BASE;
  const fallback = !!src && src.base !== preferred;
  info.textContent = src
    ? ` · ${useApi ? "API" : "Server"}: ${hostLabel(src.base)}${fallback ? " ⚠ Fallback" : ""}`
    : "";
  info.classList.toggle("fallback", fallback);
  info.title = sources
    .map((x) => `${SOURCE_LABELS[x.key] || MODELS[x.key]?.label || x.key}: ${hostLabel(x.base)}`)
    .join("\n");
}
onApiSourceChange(updateSourceInfo);

// --- Zeitschieber aus meta.json des gewählten Modells -----------------------
// Ohne diese Angaben bleibt der Berechnen-Knopf gesperrt. Scheitert der Abruf,
// wird er deshalb von selbst wiederholt: nach 10 s, dann in wachsenden
// Abständen bis 60 s, sofort bei neuem Startpunkt oder wenn das Netz zurückkommt.
function retryMeta() {
  if (!state.meta && metaTimer) loadMeta({ retry: true });
}
window.addEventListener("online", retryMeta);

async function loadMeta({ retry = false } = {}) {
  const modelKey = el("model").value;
  const model = MODELS[modelKey];
  const seq = ++metaSeq;
  clearTimeout(metaTimer);
  metaTimer = null;
  if (!retry) {
    metaDelayS = 10;
    setStatus("Lade Modelllauf-Info …");
  }
  try {
    const meta = isS3Model(modelKey) ? await fetchS3Meta(model.dataset)
      : await (await fetchWithFallback(API_BASES, `/data/${model.dataset}/static/meta.json`, {
        sourceKey: model.apiModel,
      })).json();
    if (seq !== metaSeq) return; // Modell gewechselt oder neuer Versuch
    if (!Number.isFinite(meta?.last_run_initialisation_time)) throw new Error("ungültige Antwort vom Server");
    // data_end_time endet bei S3 mit dem jüngsten (evtl. kurzen) Lauf.
    const t1 = isS3Model(modelKey)
      ? meta.last_run_initialisation_time + model.maxForecastH * 3600 : meta.data_end_time;
    state.meta = { t1, runInit: meta.last_run_initialisation_time };
    const slider = el("timeslider");
    const prev = +slider.value || null;
    slider.min = Math.ceil(backEdgeSec() / 3600);
    slider.max = Math.floor(forwardEdgeSec() / 3600);
    // Beim ersten Laden auf die aktuelle Uhrzeit (auf volle Stunde gerundet)
    // stellen, bei Modellwechsel die gewählte Zeit behalten — jeweils auf den
    // verfügbaren Zeitraum begrenzt.
    const want = prev ?? Math.round(Date.now() / 3600e3);
    slider.value = Math.min(Math.max(want, +slider.min), +slider.max);
    el("runinfo").textContent = ` · Daten bis ${fmtTime(t1 * 1000)}`;
    updateSourceInfo();
    updateTimeLabel();
    refreshRunGaps();
    updateReachHint();
    timeline?.refresh();
    // beim Wiederholen nur die eigene Meldung löschen
    if (!retry || el("status").textContent === metaError) setStatus("");
  } catch (err) {
    if (seq !== metaSeq) return;
    if (!retry || el("status").textContent === metaError) {
      metaError = `Modelllauf-Info nicht erreichbar: ${errText(err)}. Neuer Versuch folgt von selbst.`;
      setStatus(metaError, true);
    }
    state.meta = null;
    metaTimer = setTimeout(retryMeta, metaDelayS * 1000);
    metaDelayS = Math.min(60, metaDelayS * 2);
  }
  updateModelRunHint();
  updateRunButton();
  el("nowbtn").disabled = !state.meta;
}

// Infobutton neben der Modellauswahl: zeigt den Initialisierungszeitpunkt
// des aktuell geladenen Modelllaufs (z. B. "00-UTC-Lauf"), analog zu
// droneforecast/src/app.js.
el("model-run-info").addEventListener("click", () => {
  const hint = el("model-run-hint");
  const show = hint.hidden;
  hint.hidden = !show;
  el("model-run-info").setAttribute("aria-pressed", String(show));
});

function updateModelRunHint() {
  const t = state.meta?.runInit;
  const hint = el("model-run-hint");
  hint.textContent = Number.isFinite(t)
    ? `Modelllauf: ${fmtTime(t * 1000)}`
    : "Modelllauf: nicht verfügbar";
}

function updateTimeLabel() {
  el("timelabel").textContent = fmtTime(+el("timeslider").value * 3600e3);
}

// Rückwärtskante des Zeitschiebers: der gewählte Rückblick (pastDays) vor dem
// letzten Modelllauf -- gilt für beide Rechenvarianten, da beide denselben
// Schieber/State nutzen.
function backEdgeSec() {
  if (!state.meta) return null;
  return state.meta.runInit - pastDays * 24 * 3600;
}

// Bei Rückwärtstrajektorien ist der gesetzte Punkt/Zeitpunkt die Ankunft.
function updateDirectionLabels() {
  const back = +el("direction").value === -1;
  el("pointlabel").textContent = back ? "Zielpunkt" : "Startpunkt";
  el("timeheadlabel").innerHTML = `${back ? "Zielzeit" : "Startzeit"} <span class="hint">(UTC)</span>`;
}

// Vorwärtskante, bis zu der Läufe (und der Zeitschieber) reichen dürfen —
// modusabhängig: API-Modus liest state.meta.t1 (.om-Mirror-Retention), die
// clientseitige Berechnung fragt live bei der Forecast-API nach (siehe
// windfield.js) und reicht daher bis zum vollen Modell-Horizont
// (MODELS[...].maxForecastH) ab dem Modelllauf.
function forwardEdgeSec() {
  if (!state.meta) return null;
  return apiMode()
    ? state.meta.t1
    : state.meta.runInit + MODELS[el("model").value].maxForecastH * 3600;
}

// Zeitschieber-Grenzen neu ziehen, wenn sich Rechenmodus oder Rückblick
// ändern (ohne meta.json neu zu laden) — sonst bliebe der Schieber z. B. im
// clientseitigen Modus fälschlich auf der kürzeren API-Kante stehen.
function syncSliderBounds() {
  if (!state.meta) return;
  const slider = el("timeslider");
  const prev = +slider.value;
  slider.min = Math.ceil(backEdgeSec() / 3600);
  slider.max = Math.floor(forwardEdgeSec() / 3600);
  slider.value = Math.min(Math.max(prev, +slider.min), +slider.max);
  updateTimeLabel();
  refreshRunGaps();
  timeline?.refresh();
}

// Vorab-Hinweis, wie weit die Daten in der gewählten Richtung ab dem
// gewählten Zeitpunkt reichen — nur Transparenz, kein harter Block.
function updateReachHint() {
  const box = el("reachhint");
  if (!state.meta) { box.textContent = ""; box.classList.remove("error"); return; }
  const dir = +el("direction").value;
  const dur = Math.min(maxDurationH(), Math.max(1, +el("duration").value || 12));
  const t0Ms = +el("timeslider").value * 3600e3;
  const back = dir === -1;
  // Mit Einzelläufen zählt der, der am kürzesten reicht.
  const runs = chosenRuns();
  const edgeMs = 1000 * (runs.length
    ? (back ? Math.max(...runs.map((x) => x.sec)) : Math.min(...runs.map((x) => x.endSec)))
    : (back ? backEdgeSec() : forwardEdgeSec()));
  const availH = Math.max(0, (back ? t0Ms - edgeMs : edgeMs - t0Ms) / 3600e3);
  const word = back ? "rückwärts" : "vorwärts";
  if (availH < dur) {
    box.textContent = `Nur ${Math.floor(availH)} h Daten ${word} (bis ${fmtTime(edgeMs)}) — ` +
      (runs.length > 1 ? "der kürzeste gewählte Lauf endet dort." : "Trajektorie endet dort.");
    box.classList.add("error");
  } else {
    box.textContent = `${dur} h ${word} bis ${fmtTime(t0Ms + dir * dur * 3600e3)} — innerhalb der Daten.`;
    box.classList.remove("error");
  }
}

el("timeslider").addEventListener("input", () => {
  updateTimeLabel();
  refreshRunGaps();
  updateReachHint();
  markStale();
});
/** Startzeit/Richtung geändert: welche Läufe passen noch? */
function refreshRunGaps() {
  if (!runSel.list) return;
  renderRuns();
  if (runSel.picked.size) renderBar(); // Vergleichsmodus kann kippen
}
el("timeslider").addEventListener("change", persist);

// „Jetzt"-Knopf neben der Startzeit: setzt nur den Zeitpunkt, Dauer und
// Richtung bleiben unangetastet -- feuert dieselben Ereignisse wie ein
// Ziehen am Zeitband, also identisches Verhalten (Speichern, Hinweis,
// „veraltet"-Markierung).
el("nowbtn").addEventListener("click", () => {
  const slider = el("timeslider");
  const want = Math.round(Date.now() / 3600e3);
  slider.value = String(Math.min(Math.max(want, +slider.min), +slider.max));
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  slider.dispatchEvent(new Event("change", { bubbles: true }));
});

el("duration").addEventListener("input", () => { updateReachHint(); markStale(); });
el("direction").addEventListener("change", () => {
  updateDirectionLabels();
  refreshRunGaps();
  updateHeightContext(); // „am Startort"/„am Zielort" hängt an der Richtung
  updateReachHint();
  markStale();
});
el("model").addEventListener("change", () => {
  persist();
  // Läufe gehören zum Modell: Auswahl verwerfen, offene Liste neu laden.
  runSel.picked.clear();
  runSel.seq++;
  runSel.list = null;
  runSel.error = null;
  if (el("runsbox").open) loadRuns(); else renderRuns();
  renderBar();
  syncDurationBounds(); // maxDurationH() hängt vom Modell ab (ICON-D2 48 h, ICON-EU 120 h)
  loadMeta();
  updateWDetection();
  fetchStartElevation(); // Modellorographie unterscheidet sich je Modell
  markStale();
});
// Beim Wechsel des Höhenbezugs die vorhandenen Höhen physisch beibehalten:
// AGL→AMSL addiert die Geländehöhe, AMSL→AGL zieht sie ab (gerundet auf die
// Schrittweite). Ohne bekannte Geländehöhe wird nur neu beschriftet.
el("refmode").addEventListener("change", () => {
  convertHeightsForRefmode(el("refmode").value);
  updateHeightContext();
  renderBar();
  persist();
  maybeLive();
  markStaleUnlessLive();
});

function convertHeightsForRefmode(toMode) {
  const elev = state.startElevation;
  if (elev == null || !heightColors.size) return;
  const shift = toMode === "amsl" ? elev : -elev;
  const items = [...heightColors.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([m, color]) => ({ raw: m + shift, color, wasActive: m === activeHeight }));
  // Lineal-Maximum bei Bedarf anheben, damit keine Höhe oben herausfällt.
  const maxRaw = Math.max(...items.map((i) => i.raw));
  if (maxRaw > barMax) {
    barMax = BAR_MAX_OPTIONS.find((v) => v >= maxRaw) ?? HEIGHT_MAX;
    el("barmax").value = barMax;
  }
  heightColors.clear();
  activeHeight = null;
  for (const it of items) {
    const m = snapMeters(it.raw); // rastert und begrenzt auf [HEIGHT_MIN, barMax]
    if (heightColors.has(m)) continue; // unter Grund geratene Höhen können zusammenfallen
    heightColors.set(m, it.color);
    if (it.wasActive) activeHeight = m;
  }
  if (activeHeight == null && heightColors.size) {
    activeHeight = [...heightColors.keys()].sort((a, b) => a - b)[0];
  }
}

function updateRunButton() {
  // Während der Lauf läuft, bleibt der Knopf aktiv — ein Klick bricht dann ab.
  el("run").disabled = !state.running && (!state.start || !state.meta);
}

/** Lässt den Knopf während der Berechnung zum Abbrechen-Knopf werden, statt
 *  ein zweites Element neben ihm einzublenden. */
function setRunning(running) {
  state.running = running;
  const btn = el("run");
  paintRunButton();
  btn.classList.toggle("running", running);
  updateRunButton();
}

function isAbort(err) {
  return err?.name === "AbortError";
}

/** fraction: null blendet den Balken aus, "indeterminate" zeigt einen
 *  wandernden Balken (Dauer unbekannt), sonst ein Anteil 0..1. */
function setProgress(fraction) {
  const bar = el("progress");
  if (fraction == null) {
    bar.hidden = true;
    bar.classList.remove("indeterminate", "busy");
    // Inline-Breite wieder freigeben statt auf 0% zu fixieren — sonst
    // übersteuert sie beim nächsten Lauf die 40%-Breite aus der
    // .indeterminate-Regel (Inline-Style schlägt Klassenregel), und der
    // wandernde Balken bleibt unsichtbar auf Breite 0 hängen.
    el("progressbar").style.width = "";
    return;
  }
  bar.hidden = false;
  if (fraction === "indeterminate") {
    bar.classList.add("indeterminate");
    bar.classList.remove("busy");
    el("progressbar").style.width = "";
  } else {
    // Zwischen den Prozentsprüngen (ein Höhenpunkt kann selbst noch
    // Gitterdaten nachladen) sonst ein laufendes Streifenmuster statt eines
    // erstarrt wirkenden Balkens — s. Kommentar bei #progress.busy in style.css.
    bar.classList.remove("indeterminate");
    bar.classList.add("busy");
    el("progressbar").style.width = `${Math.round(fraction * 100)}%`;
  }
}

// --- Berechnung -------------------------------------------------------------
let runAbortCtrl = null;

function cancelRun() {
  runAbortCtrl?.abort();
  setStatus("Breche ab …");
}

el("run").addEventListener("click", () => {
  if (state.running) cancelRun();
  else runTrajectories();
});

/** Convert Trajectories-API GeoJSON back into the app's run objects. */
function runsFromApiGeoJSON(gj, { mode, modelKey, direction, duration, t0Ms, compareMode }) {
  const lines = (gj.features || []).filter(
    (f) => f.geometry?.type === "LineString" && f.properties?.kind === "trajectory",
  );
  const markers = (gj.features || []).filter(
    (f) => f.geometry?.type === "Point" && f.properties?.kind === "marker",
  );
  const runs = [];
  for (const f of lines) {
    const p = f.properties || {};
    const times = p.times || [];
    const coords = f.geometry.coordinates || [];
    const points = [];
    for (let i = 0; i < coords.length; i++) {
      const c = coords[i];
      const tMs = times[i]
        ? Date.parse(times[i])
        : t0Ms + (direction > 0 ? 1 : -1) * i * 60000;
      points.push({
        lat: c[1],
        lon: c[0],
        z: c.length > 2 ? c[2] : null,
        tMs,
      });
    }
    if (points.length < 2) continue;
    const heightM = +p.start_height_m;
    const method = p.vertical_motion || "height";
    const rawLabel = typeof p.label === "string" ? p.label : "";
    const label = rawLabel.slice(0, 120).replace(/[<>&"]/g, "")
      || `${fmtHeight(heightM)} ${mode.toUpperCase()}`;
    const style = METHODS.find((m) => m.key === method);
    // Die Farbe kommt aus dem Höhenbalken — er ist die Legende, die der Nutzer
    // vor sich hat. Der Server legt in `stroke`/`color` zwar eine eigene
    // Palette bei, kann die Zuordnung am Balken aber nicht kennen: er verteilt
    // sie nach SORTIERTER Höhe (python/trajectories/compute.py), während eine
    // Höhe hier ihre Farbe behält, wenn man sie verschiebt. Zieht man den
    // untersten Punkt nach oben, rutscht die Serverfarbe deshalb auf den
    // Nachbarn — Karte, Ergebnisliste und GRAMET widersprachen dann dem
    // Balken. Serverfarbe nur noch als Rückfall für Höhen, die der Balken
    // nicht kennt. Gleiche Regel wie im Browser-Pfad (s. `computeOne`).
    const cssColor = /^#[0-9a-f]{3,8}$/i.test(p.stroke || p.color || "")
      ? (p.stroke || p.color)
      : null;
    const color = compareMode
      ? (style?.color || cssColor || colorFor(heightM))
      : (heightColors.get(heightM) || cssColor || colorFor(heightM));
    const dash = style?.dash || null;
    const lineMarkers = markers
      .filter((m) => (m.properties?.label || "") === label)
      .map((m) => {
        const mp = m.properties || {};
        const mc = m.geometry.coordinates || [];
        const spdMs = ((mp.wind_speed_kmh || 0) / 3.6);
        const dirRad = ((mp.wind_direction_deg || 0) * Math.PI) / 180;
        // Same convention as drawTrajectory: dir = atan2(-u, -v) "from".
        const u = -spdMs * Math.sin(dirRad);
        const v = -spdMs * Math.cos(dirRad);
        const met = (mp.temperature_c != null || mp.pressure_hpa != null)
          ? {
            t: mp.temperature_c,
            td: mp.dewpoint_c,
            rh: mp.relative_humidity_pct,
            p: mp.pressure_hpa,
            clc: mp.cloud_cover_pct,
            ww: mp.weather_code,
            t2m: mp.temperature_2m_c,
            rh2m: mp.relative_humidity_2m_pct,
          }
          : null;
        return {
          lat: mc[1],
          lon: mc[0],
          z: mc.length > 2 ? mc[2] : null,
          tMs: mp.time ? Date.parse(mp.time) : points[0].tMs,
          u, v, met,
          heightAglM: Number.isFinite(mp.height_agl_m) ? mp.height_agl_m : null,
          w: Number.isFinite(mp.vertical_velocity_ms) ? mp.vertical_velocity_ms : null,
        };
      });
    const rawTerrain = Array.isArray(p.terrain_m) ? p.terrain_m : null;
    const terrain = points.map((_, i) => {
      const g = rawTerrain ? rawTerrain[i] : null;
      return Number.isFinite(g) ? +g : null;
    });
    runs.push({
      r: {
        points,
        markers: lineMarkers,
        status: p.status || "ok",
        reason: p.stop_reason || null,
      },
      color,
      label,
      heightM: Number.isFinite(heightM) ? heightM : 0,
      method,
      dash,
      terrain,
    });
  }
  return runs.sort((a, b) => a.heightM - b.heightM);
}

async function runTrajectoriesViaApi({
  modelKey, lat, lon, methods, compareMode,
  activeHeights, markerIntervalSec, mode, direction, duration, t0Ms,
}) {
  const abortCtrl = new AbortController();
  runAbortCtrl = abortCtrl;
  let timedOut = false;
  const timeoutId = setTimeout(() => { timedOut = true; abortCtrl.abort(); }, 120000);
  setRunning(true);
  setProgress("indeterminate");
  const seq0 = changeSeq;
  const placeName = el("geocode")?.value.trim() ?? "";
  // Linien, Ergebnisliste, Download, Vertikalprofil, 3D und GRAMET NICHT hier
  // schon leeren: bricht die Anfrage ab (Timeout, Server-Fehler), bleibt der
  // vorige Lauf überall stehen (erst der Erfolgspfad unten ersetzt ihn).
  state.live = null;
  setStatus("API: lade Trajektorien …");

  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    models: modelKey,
    time: new Date(t0Ms).toISOString().replace(/\.\d{3}Z$/, "Z"),
    timeformat: "iso8601",
    forecast_hours: String(duration),
    vertical_motion: methods.join(","),
    direction: direction > 0 ? "forward" : "backward",
    marker_interval: String(markerIntervalSec / 60),
    met_extras: String(el("metextras").checked),
    format: "geojson",
    backend: "auto",
  });
  if (mode === "amsl") params.set("height_amsl", activeHeights.join(","));
  else params.set("height_agl", activeHeights.join(","));

  const t0 = performance.now();
  try {
    const pathAndQuery = `/v1/trajectory?${params}`;
    if (DEBUG) console.debug("[traj] API", TRAJECTORY_API_BASES, pathAndQuery);
    // Primär trajectory.wetterheidi.de, bei Netzwerk-/HTTP-Fehler Michaels
    // Instanz (TRAJECTORY_API_BASES); erst wenn beide scheitern, greift die
    // Fehlerbehandlung unten.
    const resp = await fetchWithFallback(TRAJECTORY_API_BASES, pathAndQuery, {
      signal: abortCtrl.signal, sourceKey: "trajectory",
    });
    const body = await resp.text();
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(`Serverfehler ${resp.status}: ${body.slice(0, 180)}`);
    }
    const ms = performance.now() - t0;
    if (!resp.ok || data?.error) {
      throw new Error(data?.reason || `HTTP ${resp.status}`);
    }
    const runs = runsFromApiGeoJSON(data, {
      mode, modelKey, direction, duration, t0Ms, compareMode,
    });
    if (!runs.length) throw new Error("API lieferte keine Trajektorien");

    // Liefert der Server Bewölkung/WW (Zusatzparameter) oder w nicht (lokaler
    // OM-Datensatz ohne cloud_cover/weather_code/w), an den Marken nachholen.
    // Ein Fehler dabei kostet nur diese Werte, nicht den Lauf.
    // Ältere Serverstände setzen keine Marke am Startzeitpunkt – dann fehlte
    // im Trajektorienverlauf der Anfang; hier ergänzen und mit befüllen.
    let metNote = "";
    const wPrefix = wPrefixByModel.get(modelKey) ?? null;
    addMissingStartMarkers(runs, { metExtras: el("metextras").checked, mode });
    if (markersMissingMet(runs, { wPrefix }).length) {
      setStatus("API: ergänze fehlende Werte an den Marken …");
      try {
        await fillMissingMet(runs, modelKey, { signal: abortCtrl.signal, wPrefix });
      } catch (err) {
        if (isAbort(err)) throw err;
        metNote = " · Zusatzwerte an den Marken nicht verfügbar";
        console.warn("[traj] Werte an den Marken nachholen:", err);
      }
      dropIncompleteStartMarkers(runs);
    }

    state.layers.clearLayers();
    state.pinLayers.clearLayers();
    state.pinRuns.clear();
    state.pinKey = "";
    el("results").innerHTML = "";
    el("altprofile").hidden = true;
    for (const run of runs) attachRunLayer(run, state.layers);
    for (const run of runs) drawCasing(run.r, run.layer);
    for (const run of runs) drawTrajectory(run.r, run.color, run.label, run.dash, run.layer);
    for (const run of runs) reportResult(run);

    state.lastRuns = { runs, modelKey, mode, t0Ms, duration, direction, placeName };
    cockpitMap.publish();
    el("download").disabled = false;
    // Vertikalprofil: terrain_m from API (model orography along each path).
    state.altProfile = {
      runs: runs.map((run) => ({
        ...run,
        terrain: run.terrain || run.r.points.map(() => null),
      })),
      t0Ms,
      direction,
      overlay: compareMode,
    };
    const g0 = runs[0]?.terrain?.find((g) => Number.isFinite(g));
    if (Number.isFinite(g0)) state.startElevation = g0;
    el("altprofilebtn").disabled = runs.length === 0;
    el("view3dbtn").disabled = !view3dAvailable();
    syncGrametButton();
    refreshGramet();
    refreshAltProfile();
    syncAltProfileHeightSelect();
    syncAltProfileMethodSelect();
    clearStale(seq0);
    setStatus(`API: ${runs.length} Trajektorie(n) · ${fmtMs(ms)}${metNote}`);
  } catch (err) {
    if (timedOut) runFailed("API-Fehler: keine Antwort innerhalb von 2 Minuten.", true);
    else if (isAbort(err)) runFailed("Abgebrochen.");
    else runFailed(`API-Fehler: ${errText(err).replace(/\.$/, "")}.`, true);
  } finally {
    clearTimeout(timeoutId);
    setRunning(false);
    setProgress(null);
    if (runAbortCtrl === abortCtrl) runAbortCtrl = null;
  }
}

/** Format wall time for status line (API fetch or browser compute). */
function fmtMs(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

async function runTrajectories() {
  const modelKey = el("model").value;
  const model = MODELS[modelKey];
  const { lat, lon } = state.start;
  const liveMode = el("livemode").checked;
  const methods = selectedMethods();
  // Mehrere Methoden ergeben nur bei genau einer Starthöhe eine lesbare
  // Darstellung (Farbe kodiert dann die Methode statt der Höhe). Verglichen
  // wird am aktiven Balkenpunkt; die übrigen Punkte bleiben erhalten.
  // Für mehrere Modellläufe gilt dasselbe (Farbe kodiert dann den Lauf).
  // [null] = kein Einzellauf, sondern die jüngsten Daten des Servers.
  const picked = chosenRuns();
  if (runSel.picked.size && !picked.length) {
    return setStatus("Kein gewählter Modelllauf deckt die Startzeit ab.", true);
  }
  if (methods.length > 1 && picked.length > 1) {
    return setStatus("Bitte entweder mehrere Methoden oder mehrere Modellläufe vergleichen, nicht beides zugleich.", true);
  }
  const modelRuns = picked.length ? picked : [null];
  const runCompare = modelRuns.length > 1;
  const compareMode = methods.length > 1 || runCompare;
  // Pin-Modus: reiner Höhen-Live-Betrieb. Die aktive Höhe rechnet bei jeder
  // Balkenbewegung neu (Scrub), die übrigen Balkenpunkte bleiben als „Pins"
  // stehen. Im Methodenvergleich gibt es keine Pins.
  const pinMode = liveMode && !compareMode;
  const allBarHeights = [...heightColors.keys()].sort((a, b) => a - b);
  // Live-Modus und Methodenvergleich rechnen an der aktiven Höhe; sonst alle
  // Höhen des Balkens.
  const activeHeights = (liveMode || compareMode)
    ? (activeHeight != null ? [activeHeight] : [])
    : allBarHeights;
  // Pins sind die übrigen Balkenhöhen (nur im Pin-Modus).
  const pinHeights = pinMode ? allBarHeights.filter((m) => m !== activeHeight) : [];
  const markerIntervalSec = +el("markerint").value;
  const mode = el("refmode").value;
  if (!methods.length) {
    return setStatus("Bitte mindestens eine Methode wählen.", true);
  }
  const direction = +el("direction").value;
  const duration = Math.min(maxDurationH(), Math.max(1, +el("duration").value || 12));
  const t0Ms = +el("timeslider").value * 3600e3;

  if (!activeHeights.length) {
    return setStatus(compareMode
      ? "Bitte einen Höhenpunkt am Balken für den Vergleich wählen."
      : "Bitte eine Höhe am Balken wählen.", true);
  }
  const b = model.bbox;
  if (lat < b.latMin || lat > b.latMax || lon < b.lonMin || lon > b.lonMax) {
    return setStatus(`Startpunkt liegt außerhalb des ${model.label}-Gebiets.`, true);
  }
  geocode?.recordHistory(lat, lon);

  // Optional: Trajectories-HTTP-API statt Browser-Windfeld/Integrator.
  if (apiMode()) {
    return runTrajectoriesViaApi({
      modelKey, model, lat, lon, methods, compareMode,
      activeHeights, markerIntervalSec, mode, direction, duration, t0Ms,
    });
  }

  // Signatur der Nicht-Höhen-Parameter (zugleich der Windfeld-Cache-Schlüssel:
  // Modell, Vertikaloption, Zeitfenster, Richtung, Startregion). Bleibt sie
  // gleich, hat sich nur die aktive Höhe bewegt → Scrub-Lauf: nur die aktive
  // Linie neu, die Pins bleiben. Ändert sie sich → Full-Lauf: alles neu.
  const metExtras = el("metextras").checked;
  const sig = [modelKey, methods.join("+"), t0Ms, duration, direction, metExtras,
    Math.round(lat), Math.round(lon)].join("|");
  // Wie hoch das Windfeld reichen muss, um alle diesmal benötigten Höhen
  // (aktiv + Pins) abzudecken.
  const requiredTop = Math.max(...activeHeights, ...pinHeights);
  const canReuse = state.live?.sig === sig && requiredTop <= state.live.spanTop;
  // Scrub (Pins behalten, keine Neuzeichnung) nur, wenn sich wirklich
  // ausschließlich die aktive Höhe geändert hat. pinSig fasst alle übrigen
  // pfadbestimmenden Größen exakt (inkl. Höhenbezug und ungerundetem
  // Startpunkt) — sonst wären die Pins zu anderen Parametern gerechnet als
  // die aktive Linie.
  const pinSig = [sig, mode, lat, lon].join("|");
  // Pins gehören zu einem Modelllauf; ein anderer Lauf heißt neu zeichnen. Im
  // Ergebnis-Cache steckt der Lauf dagegen im Schlüssel (s. computeOne).
  const scrubSig = `${pinSig}|${modelRuns[0]?.sec ?? ""}`;
  const scrub = pinMode && canReuse && state.live?.scrubSig === scrubSig;
  // Ergebnis-Cache über volle Neuberechnungen hinweg — unabhängig vom
  // Live-Modus: eine Höhe+Methode bleibt gültig, solange pinSig unverändert
  // ist. So kostet eine am Balken neu hinzugefügte Höhe nur sich selbst,
  // nicht die bereits berechneten Trajektorien (s. computeOne unten).
  if (state.runCache?.pinSig !== pinSig) state.runCache = { pinSig, map: new Map() };
  const runCache = state.runCache.map;

  const abortCtrl = new AbortController();
  runAbortCtrl = abortCtrl;
  setRunning(true);
  const seq0 = changeSeq;
  const placeName = el("geocode")?.value.trim() ?? "";
  if (!scrub) {
    // Full-Lauf: Pins neu rechnen. Ihre Linien stehen noch; pinKey null heißt
    // „auf jeden Fall neu zeichnen“, auch wenn erst ein späterer Lauf gelingt.
    state.pinRuns.clear();
    state.pinKey = null;
  }
  // Linien, Ergebnisliste und Ausgaben NICHT hier schon leeren (s. gleiche
  // Begründung in runTrajectoriesViaApi oben): scheitert der Lauf (z. B.
  // Windfeld-Abruf), bleibt der vorige überall stehen.
  setStatus("Berechne …");
  const t0 = performance.now();
  let doneActive = 0;

  try {
    // Im Live-Modus das Windfeld über Läufe hinweg behalten, solange die
    // Signatur gleich bleibt und die Höhe ins geladene Levelfenster passt.
    // Je Modelllauf ein eigenes Windfeld (Schlüssel: Initialisierung).
    if (!canReuse) {
      // Das Windfeld deckt immer den ganzen Balken ab (nicht nur die aktuell
      // gewählten Höhen), damit auch später hinzugefügte Höhen bis barMax ohne
      // erneuten Netzwerk-Abruf bedient werden — unabhängig vom Live-Modus.
      state.live = { wfs: new Map(), sig, spanTop: Math.max(barMax, ...activeHeights, ...pinHeights) };
    }
    const live = state.live;
    const tEnd = t0Ms + direction * duration * 3600e3;
    const windFieldFor = async (mRun) => {
      const key = mRun?.sec ?? null;
      let wf = live.wfs.get(key);
      if (!wf) {
        // Scrub-Läufe im Live-Modus sind fast immer sehr kurz — der wandernde
        // Balken lohnt sich nur, wenn tatsächlich ein Windfeld geholt wird.
        if (!scrub && !doneActive) setProgress("indeterminate");
        wf = new (await windFieldClass(modelKey))(modelKey, { wVarPrefix, debug: DEBUG, signal: abortCtrl.signal, run: mRun });
        await wf.init(lat, lon, live.spanTop, Math.min(t0Ms, tEnd), Math.max(t0Ms, tEnd), methods, metExtras);
        live.wfs.set(key, wf);
        if (DEBUG) {
          console.debug(`[traj] Modell ${modelKey}${mRun ? `, Lauf ${fmtRun(mRun.sec)}` : ""}, Methoden ${methods.join("+")}, ` +
            `Levelfenster ${wf.levels.at(-1)}–${wf.levels[0]} (${wf.levels.length} Level), ` +
            `Zeitfenster ${wf.startDate}…${wf.endDate}`);
        }
      }
      // Windfeld kann aus einem früheren Lauf (anderer AbortController) stammen
      // — an das aktuelle Abbruch-Signal koppeln.
      wf.signal = abortCtrl.signal;
      return wf;
    };
    // Aktuelle Pin-Parameter merken (auch bei wiederverwendetem Windfeld), damit
    // der nächste Lauf Scrub gegen genau diesen Stand prüfen kann.
    live.scrubSig = scrubSig;

    // Einen Lauf (Höhe × Methode) rechnen — oder aus dem Ergebnis-Cache
    // übernehmen, falls Ort/Zeit/Methode/Modell (pinSig) seit dem letzten
    // Lauf unverändert sind.
    const styleOf = (heightM, method, mRun) => {
      if (runCompare) return { color: runSel.picked.get(mRun.sec), dash: null };
      const style = METHODS.find((m) => m.key === method);
      return compareMode ? { color: style.color, dash: style.dash } : { color: colorFor(heightM), dash: null };
    };
    const computeOne = async (heightM, method, mRun) => {
      const cacheKey = `${heightM}|${method}|${mRun?.sec ?? ""}`;
      const cached = runCache.get(cacheKey);
      // Farbe neu setzen: derselbe Lauf kann einmal einzeln (Höhenfarbe) und
      // einmal im Vergleich (Lauffarbe) gezeigt werden.
      if (cached) return Object.assign(cached, styleOf(heightM, method, mRun));
      const wf = await windFieldFor(mRun);
      const { target, label } = await makeTarget(wf, lat, lon, heightM, mode, method, t0Ms);
      const r = await computeTrajectory({
        windAt: wf.windAt.bind(wf),
        lat0: lat, lon0: lon, target, t0Ms,
        durationHours: duration, direction, gridMeters: model.gridMeters,
        markerIntervalSec, signal: abortCtrl.signal,
      });
      // AGL-Höhe je Marker und Gelände entlang des Pfades aus dem Windfeld
      // dieses Laufs (Marken-Popup, GeoJSON-Export, Trajektorienverlauf).
      for (const m of r.markers) {
        const terr = wf.elevationAt(m.lat, m.lon);
        m.heightAglM = Number.isFinite(m.z) && Number.isFinite(terr) ? m.z - terr : null;
      }
      const run = {
        r, heightM, method, ...styleOf(heightM, method, mRun),
        label: mRun ? `${label} · Lauf ${fmtRun(mRun.sec)}` : label,
        runSec: mRun?.sec ?? null,
        terrain: r.points.map((p) => wf.elevationAt(p.lat, p.lon)),
      };
      runCache.set(cacheKey, run);
      return run;
    };
    // Eine scheiternde Methode/Höhe soll die übrigen nicht mitreißen.
    const errorLines = [];
    let firstErr = null;
    const reportError = (labelText, color, err) => {
      firstErr ??= err;
      const line = document.createElement("div");
      line.className = "result-line";
      line.innerHTML = `<span class="chip" style="background:${color}"></span>` +
        `${labelText} <span class="note">Fehler: ${errText(err)}</span>`;
      errorLines.push(line);
    };

    // Aktive Läufe: entweder mehrere Höhen × eine Methode × ein Modelllauf
    // oder eine Höhe × mehrere Methoden bzw. Modellläufe (oben abgesichert).
    const activeRuns = [];
    const jobs = activeHeights.flatMap((heightM) =>
      methods.flatMap((method) => modelRuns.map((mRun) => ({ heightM, method, mRun }))));
    const done = new Array(jobs.length); // Reihenfolge der jobs behalten
    const runJob = async ({ heightM, method, mRun }, i) => {
      const name = runCompare ? `Lauf ${fmtRun(mRun.sec)}`
        : compareMode ? METHODS.find((m) => m.key === method).label : fmtHeight(heightM);
      setStatus(`Berechne ${name} …`);
      try {
        done[i] = await computeOne(heightM, method, mRun);
      } catch (err) {
        if (isAbort(err)) throw err;
        reportError(name, styleOf(heightM, method, mRun).color, err);
      }
      doneActive++;
      if (!scrub) setProgress(doneActive / jobs.length);
    };
    // Modellläufe haben je ein eigenes Windfeld und laden daher unabhängig --
    // bis zu vier gleichzeitig. Höhen/Methoden teilen sich eines und
    // profitieren nacheinander vom Punkt-Cache. Bei S3-Modellen bremst die
    // Antwortzeit je Anfrage, nicht die Menge: dort laufen auch Höhen parallel.
    const queue = jobs.map((job, i) => [job, i]);
    const worker = async () => {
      for (let q = queue.shift(); q; q = queue.shift()) await runJob(...q);
    };
    await Promise.all(Array.from({ length: runCompare || isS3Model(modelKey) ? 4 : 1 }, worker));
    activeRuns.push(...done.filter(Boolean));

    // Pins: aus dem Cache halten, nur fehlende (z. B. gerade deaktivierte)
    // Höhen einmalig mit dem gecachten Windfeld nachrechnen.
    const pinRunList = [];
    if (pinMode) {
      for (const heightM of pinHeights) {
        let run = state.pinRuns.get(heightM);
        if (!run) {
          try {
            run = await computeOne(heightM, methods[0], modelRuns[0]);
            state.pinRuns.set(heightM, run);
          } catch (err) {
            if (isAbort(err)) throw err;
            reportError(fmtHeight(heightM), colorFor(heightM), err);
            continue;
          }
        }
        pinRunList.push(run);
      }
      // Cache von Höhen befreien, die nicht mehr Pin sind (weg vom Balken oder
      // jetzt aktiv).
      for (const m of [...state.pinRuns.keys()]) {
        if (!pinHeights.includes(m)) state.pinRuns.delete(m);
      }
    }

    // Gar nichts gelungen (z. B. kein Netz): wie ein Fehler des ganzen Laufs
    if (firstErr && !activeRuns.length && !pinRunList.length) throw firstErr;

    // Ab hier ersetzt der neue Lauf den vorigen
    const altProfileWasOpen = !el("altprofile").hidden;
    el("altprofile").hidden = true;
    state.layers.clearLayers();
    el("results").replaceChildren(...errorLines);

    // Zeichnen. Pins nur neu, wenn sich ihr Satz geändert hat — reines Ziehen
    // der aktiven Höhe lässt die Pins unangetastet (kein Flackern). Je Layer
    // zwei Durchgänge (erst alle weißen Unterlagen, dann alle Farblinien),
    // sonst übermalt die Unterlage einer Linie die Nachbarlinie, wo Pfade
    // (fast) übereinanderliegen, und in Strichlücken erschiene Weiß.
    const pinKey = pinHeights.join(",");
    if (!scrub || pinKey !== state.pinKey) {
      state.pinLayers.clearLayers();
      for (const run of pinRunList) attachRunLayer(run, state.pinLayers);
      for (const run of pinRunList) drawCasing(run.r, run.layer);
      for (const run of pinRunList) drawTrajectory(run.r, run.color, run.label, run.dash, run.layer);
      state.pinKey = pinKey;
    }
    for (const run of activeRuns) attachRunLayer(run, state.layers);
    for (const run of activeRuns) drawCasing(run.r, run.layer);
    for (const run of activeRuns) drawTrajectory(run.r, run.color, run.label, run.dash, run.layer);

    // Alle sichtbaren Läufe (aktiv + Pins) nach Höhe sortiert — Ergebnisliste,
    // Vertikalprofil und 3D-Ansicht spiegeln so das gesamte Bild.
    const runs = [...activeRuns, ...pinRunList].sort((a, b) => a.heightM - b.heightM);
    for (const run of runs) reportResult(run);
    state.lastRuns = { runs, modelKey, mode, t0Ms, duration, direction, placeName };
    cockpitMap.publish();
    el("download").disabled = runs.length === 0;

    // Vertikalprofil: Modellgelände entlang jedes Pfades aus dem Punkt-Cache.
    // Im Vergleichsmodus als Overlay (ein Streifen, Gelände der Referenz).
    state.altProfile = {
      runs: runs.map((run) => ({ ...run })),
      t0Ms,
      direction,
      overlay: compareMode,
    };
    // Vertikalprofil standardmäßig zu — nur der Knopf wird aktiv. Im
    // Live-Modus bleibt ein geöffnetes Profil offen und läuft mit.
    el("altprofilebtn").disabled = runs.length === 0;
    if (liveMode && altProfileWasOpen && runs.length) reopenAltProfile();
    // Offene 3D-Ansicht läuft mit (Live-Modus, Neuberechnung).
    el("view3dbtn").disabled = !view3dAvailable();
    if (view3dMod && !el("view3d").hidden) view3dMod.update(view3dData());
    // Offenes GRAMET/Vertikalprofil ebenso — die neuen Läufe sind neue
    // Objekte, die Modul-Caches greifen also nur für unveränderte Pins.
    syncGrametButton();
    if (!grametAvailable() && !el("gramet").hidden) hideGramet();
    refreshGramet();
    refreshAltProfile();
    syncAltProfileHeightSelect();
    syncAltProfileMethodSelect();
    clearStale(seq0);
    // Scrub-Läufe sind sehr kurz und häufig — Zeit nur bei Full-Runs zeigen.
    if (!scrub) {
      setStatus(`${runs.length} Trajektorie(n) · ${fmtMs(performance.now() - t0)}`);
    } else {
      setStatus("");
    }
  } catch (err) {
    if (isAbort(err)) runFailed("Abgebrochen.");
    else runFailed(`Berechnung gescheitert: ${errText(err).replace(/\.$/, "")}.`, true);
  } finally {
    setRunning(false);
    setProgress(null);
    if (runAbortCtrl === abortCtrl) runAbortCtrl = null;
    if (liveDirty && el("livemode").checked) {
      liveDirty = false;
      setTimeout(liveRun, 0);
    }
  }
}

/** Zielfläche je Starthöhe: bei isobar/isentrop wird p0 bzw. θ0 am
 *  Startpunkt diagnostiziert und dann konstant gehalten. */
async function makeTarget(wf, lat, lon, heightM, mode, vmotion, t0Ms) {
  const ref = mode.toUpperCase();
  if (vmotion === "height") {
    return { target: { type: "height", mode, value: heightM }, label: `${fmtHeight(heightM)} ${ref}` };
  }
  const d = await wf.diagnoseAt(lat, lon, heightM, mode, t0Ms);
  if (d.error) throw new Error(d.error);
  if (vmotion === "pressure") {
    return { target: { type: "pressure", value: d.p }, label: `${fmtHeight(heightM)} → ${d.p.toFixed(0)} hPa` };
  }
  if (vmotion === "theta") {
    return { target: { type: "theta", value: d.theta }, label: `${fmtHeight(heightM)} → θ ${d.theta.toFixed(1)} K` };
  }
  return { target: { type: "z3d", value: d.zAmsl }, label: `${fmtHeight(heightM)} ${ref} (3D)` };
}

// Jede Trajektorie bekommt ihre eigene Leaflet-Layer-Gruppe (Kontur +
// Linie + Marker), verschachtelt in der übergeordneten Gruppe (state.layers
// bzw. state.pinLayers). So bleibt das Massen-Löschen per clearLayers() auf
// der übergeordneten Gruppe erhalten, während einzelne Trajektorien per
// setRunVisible() unabhängig ein-/ausgeblendet werden können, ohne
// neu zu rechnen.
function attachRunLayer(run, parentLayer) {
  run.layer = L.layerGroup();
  parentLayer.addLayer(run.layer);
  if (run.visible === undefined) run.visible = true;
  if (!run.visible) map.removeLayer(run.layer);
  return run.layer;
}

function setRunVisible(run, visible) {
  run.visible = visible;
  cockpitMap.publish();
  if (!run.layer) return;
  if (visible) run.layer.addTo(map);
  else map.removeLayer(run.layer);
}

// Weiße Unterlage als Kontrast-Ausgleich auf Kartenkacheln (eigener
// Durchgang vor allen Farblinien, siehe runTrajectories).
function drawCasing(r, layer) {
  if (r.points.length < 2) return;
  L.polyline(r.points.map((p) => [p.lat, p.lon]), {
    color: "#ffffff", weight: 6, opacity: 0.85, interactive: false, pane: "trajPane",
  }).addTo(layer);
}

function drawTrajectory(r, color, label, dash, layer) {
  if (r.points.length < 2) return;
  const latlngs = r.points.map((p) => [p.lat, p.lon]);
  L.polyline(latlngs, { color, weight: 3, opacity: 1, dashArray: dash, pane: "trajPane" }).addTo(layer)
    .bindTooltip(label, { sticky: true });

  for (const m of r.markers) {
    const marker = L.circleMarker([m.lat, m.lon], {
      radius: 4, color, weight: 2, fillColor: "#ffffff", fillOpacity: 1, pane: "trajPane",
    }).addTo(layer).bindTooltip(markerTipHtml(m, label));
    const popup = markerPopupHtml(m, label);
    if (popup) marker.bindPopup(popup);
  }
}

// Tooltip/Popup einer Zeitmarke — auch für die cockpit-Karte (cockpitMap.js).
function markerTipHtml(m, label) {
  const dir = (Math.atan2(-m.u, -m.v) * 180 / Math.PI + 360) % 360;
  const zLine = Number.isFinite(m.z) ? `<br>${fmtHeight(m.z)} NN` : "";
  return `<div class="marker-tip">${fmtTime(m.tMs)}<br>${label}<br>` +
    `${fmtWind(Math.hypot(m.u, m.v))} aus ${Math.round(dir)}°${zLine}` +
    `${m.met ? "<br><em>klicken für Details</em>" : ""}</div>`;
}

function markerPopupHtml(m, label) {
  if (!m.met) return null;
  const dir = (Math.atan2(-m.u, -m.v) * 180 / Math.PI + 360) % 360;
  const rows = [
    `<strong>${fmtTime(m.tMs)}</strong>`,
    label,
    Number.isFinite(m.z) ? `Höhe: ${fmtHeight(m.z)} NN` : null,
    Number.isFinite(m.heightAglM) ? `AGL: ${fmtHeight(m.heightAglM)}` : null,
    `Wind: ${fmtWind(Math.hypot(m.u, m.v))} aus ${Math.round(dir)}°`,
    Number.isFinite(m.met.t) ? `T: ${m.met.t.toFixed(1)} °C` : null,
    Number.isFinite(m.met.td) ? `Td: ${m.met.td.toFixed(1)} °C` : null,
    Number.isFinite(m.met.rh) ? `RH: ${Math.round(m.met.rh)} %` : null,
    Number.isFinite(m.met.p) ? `p: ${m.met.p.toFixed(0)} hPa` : null,
    Number.isFinite(m.met.clc) ? `Bedeckung: ${Math.round(m.met.clc)} %` : null,
    Number.isFinite(m.met.ww) ? `WW: ${fmtWw(m.met)}` : null,
    `${m.lat.toFixed(4)}°N ${m.lon.toFixed(4)}°E`,
  ];
  return `<div class="marker-tip">${rows.filter(Boolean).join("<br>")}</div>`;
}

// Augen-Icons (offen/durchgestrichen) als Inline-SVG — kein Icon-Font/CDN.
const EYE_OPEN = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
  '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" ' +
  'd="M1.5 12S5 5 12 5s10.5 7 10.5 7-3.5 7-10.5 7S1.5 12 1.5 12Z"/>' +
  '<circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
  '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" ' +
  'd="M1.5 12S5 5 12 5s10.5 7 10.5 7-3.5 7-10.5 7S1.5 12 1.5 12Z"/>' +
  '<circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/>' +
  '<line x1="2.5" y1="21.5" x2="21.5" y2="2.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

function reportResult(run) {
  const { r, color, label } = run;
  const line = document.createElement("div");
  line.className = "result-line";
  line.classList.toggle("run-hidden", run.visible === false);
  const end = r.points.at(-1);
  const note = r.status === "stopped"
    ? `gestoppt ${fmtTime(end.tMs)}: ${r.reason}`
    : `bis ${fmtTime(end.tMs)}`;
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "result-toggle";
  const syncToggle = (visible) => {
    toggle.innerHTML = visible ? EYE_OPEN : EYE_OFF;
    toggle.setAttribute("aria-pressed", String(visible));
    toggle.title = visible ? "Trajektorie ausblenden" : "Trajektorie einblenden";
  };
  syncToggle(run.visible !== false);
  toggle.addEventListener("click", () => {
    const visible = !(run.visible !== false);
    setRunVisible(run, visible);
    syncToggle(visible);
    line.classList.toggle("run-hidden", !visible);
  });
  line.appendChild(toggle);
  const chip = document.createElement("span");
  chip.className = "chip";
  if (/^#[0-9a-f]{3,8}$/i.test(color || "")) chip.style.background = color;
  line.appendChild(chip);
  line.appendChild(document.createTextNode(`${label} `));
  const noteEl = document.createElement("span");
  noteEl.className = "note";
  noteEl.textContent = note;
  line.appendChild(noteEl);
  el("results").appendChild(line);
}

// --- Eigene GPX-Tracks (Upload) ----------------------------------------------
// Von Trajektorien unabhängige Ebene (state.uploadLayers): bleibt beim
// Neuberechnen/Live-Scrubben unverändert stehen, bis die Nutzerin sie entfernt.
// Kein localStorage — Trackdaten aus Fremdquellen können beliebig groß sein.
const UPLOAD_COLORS = ["#6a3fa0", "#00838f", "#8d6e00", "#5d4037", "#546e7a", "#ad1457"];
let uploadSeq = 0;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function nextUploadColor() {
  const used = new Set([...state.uploads.values()].map((u) => u.color));
  return UPLOAD_COLORS.find((c) => !used.has(c)) ?? UPLOAD_COLORS[state.uploads.size % UPLOAD_COLORS.length];
}

/** Minimaler GPX-Parser: Tracks (trk/trkseg), Routen (rte) als Linien,
 *  eigenständige Wegpunkte (wpt) als Punkte. Fremdquellen liefern oft nur
 *  eines davon, daher werden alle drei toleriert. */
function parseGPX(text) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) {
    throw new Error("kein gültiges XML/GPX");
  }
  // Roh (unescaped) -- Escaping passiert je einmal an der Verwendungsstelle
  // (2D-Tooltip, 3D-InfoBox), nicht schon hier, sonst würde doppelt escaped.
  const firstText = (node, tag) => node.getElementsByTagName(tag)[0]?.textContent?.trim() || null;
  // `ele` (Meter) wird mitgenommen, wo vorhanden -- die 3D-Ansicht zeichnet
  // Punkte mit Höhe erhaben, sonst auf das Gelände geklammert.
  const eleOf = (node) => {
    const v = node.getElementsByTagName("ele")[0]?.textContent;
    const ele = v ? parseFloat(v) : NaN;
    return Number.isFinite(ele) ? ele : null;
  };
  const linePts = (node, ptTag) => {
    const pts = [];
    for (const pt of node.getElementsByTagName(ptTag)) {
      const lat = parseFloat(pt.getAttribute("lat"));
      const lon = parseFloat(pt.getAttribute("lon"));
      if (Number.isFinite(lat) && Number.isFinite(lon)) pts.push({ lat, lon, ele: eleOf(pt) });
    }
    return pts;
  };

  const lines = []; // { name, points: [{lat,lon,ele}, ...] }
  const points = []; // { name, lat, lon, ele }

  for (const trk of doc.getElementsByTagName("trk")) {
    const pts = linePts(trk, "trkpt");
    if (pts.length >= 2) lines.push({ name: firstText(trk, "name"), points: pts });
  }
  for (const rte of doc.getElementsByTagName("rte")) {
    const pts = linePts(rte, "rtept");
    if (pts.length >= 2) lines.push({ name: firstText(rte, "name"), points: pts });
  }
  for (const wpt of doc.getElementsByTagName("wpt")) {
    if (wpt.parentNode !== doc.documentElement) continue; // nur freistehende Wegpunkte
    const lat = parseFloat(wpt.getAttribute("lat"));
    const lon = parseFloat(wpt.getAttribute("lon"));
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      points.push({ name: firstText(wpt, "name"), lat, lon, ele: eleOf(wpt) });
    }
  }
  if (!lines.length && !points.length) {
    throw new Error("keine Track-, Routen- oder Wegpunkte gefunden");
  }
  return { lines, points };
}

function renderGpxList() {
  cockpitMap.publish();
  const list = el("gpxlist");
  list.replaceChildren();
  for (const [id, up] of state.uploads) {
    const row = document.createElement("div");
    row.className = "gpx-row";

    const chip = document.createElement("span");
    chip.className = "chip";
    chip.style.background = up.color;

    const name = document.createElement("span");
    name.className = "gpx-name";
    name.title = up.name;
    name.textContent = up.name;

    const count = document.createElement("span");
    count.className = "hint";
    count.textContent = `${up.count} Pkt.`;

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "gpx-rm";
    rm.title = "Entfernen";
    rm.textContent = "×";
    rm.addEventListener("click", () => removeGpxUpload(id));

    row.append(chip, name, count, rm);
    list.appendChild(row);
  }
  el("gpxclear").hidden = state.uploads.size === 0;
}

function removeGpxUpload(id) {
  const up = state.uploads.get(id);
  if (!up) return;
  state.uploadLayers.removeLayer(up.layer);
  state.uploads.delete(id);
  renderGpxList();
  refreshView3dForGpx();
}

el("gpxclear").addEventListener("click", () => {
  state.uploadLayers.clearLayers();
  state.uploads.clear();
  renderGpxList();
  refreshView3dForGpx();
});

el("gpxupload").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = ""; // erneutes Hochladen derselben Datei erlauben
  let lastErr = null;
  for (const file of files) {
    try {
      const { lines, points } = parseGPX(await file.text());
      const id = `up${++uploadSeq}`;
      const color = nextUploadColor();
      const layer = L.featureGroup(); // nicht layerGroup: getBounds() unten
      let count = 0;
      // L.polyline/circleMarker akzeptieren {lat,lon} direkt (L.latLng nutzt
      // .lon als Fallback für .lng), daher hier ohne Umformatierung.
      for (const ln of lines) {
        count += ln.points.length;
        L.polyline(ln.points, { color: "#ffffff", weight: 6, opacity: 0.7, interactive: false, pane: "trajPane" }).addTo(layer);
        L.polyline(ln.points, { color, weight: 3, opacity: 0.9, dashArray: "6 4", pane: "trajPane" })
          .addTo(layer)
          .bindTooltip(escapeHtml(ln.name || file.name), { sticky: true });
      }
      for (const p of points) {
        count += 1;
        L.circleMarker(p, { radius: 5, color, weight: 2, fillColor: "#ffffff", fillOpacity: 1, pane: "trajPane" })
          .addTo(layer)
          .bindTooltip(escapeHtml(p.name || file.name), { sticky: true });
      }
      layer.addTo(state.uploadLayers);
      state.uploads.set(id, { name: file.name, color, layer, count, raw: { lines, points } });
    } catch (err) {
      lastErr = `${file.name}: ${err.message}`;
    }
  }
  renderGpxList();
  if (state.uploadLayers.getLayers().length) {
    const bounds = state.uploadLayers.getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { maxZoom: 13, padding: [30, 30] });
  }
  if (lastErr) setStatus(`GPX-Import: ${lastErr}`, true);
  refreshView3dForGpx();
});

/** Aufruf aus dem GPX-Upload/Entfernen: 3D-Knopf freigeben und eine offene
 *  3D-Ansicht sofort nachziehen (view3dMod/view3dAvailable/view3dData
 *  stehen weiter unten -- als Funktionsdeklarationen/Modulvariable sind sie
 *  hier zur Aufrufzeit bereits initialisiert). */
function refreshView3dForGpx() {
  el("view3dbtn").disabled = !view3dAvailable();
  if (view3dMod && !el("view3d").hidden) view3dMod.update(view3dData());
  cockpitWindows.publish();
}

// --- Overlays: immer nur eines ----------------------------------------------
// Vertikalprofil, 3D-Ansicht und GRAMET liegen alle über der Kartenfläche und
// überdecken einander (das GRAMET zuoberst, s. z-index in style.css). Parallel
// geöffnet ergibt das keine zwei Ansichten, sondern eine sichtbare und eine
// vergessene -- wie in droneforecast (dort `closeProductOverlays()`) schließt
// deshalb jedes Öffnen die anderen.
function closeOtherOverlays(keep) {
  if (keep !== "altprofile" && !el("altprofile").hidden) hideAltProfile();
  if (keep !== "view3d" && !el("view3d").hidden) hide3D();
  if (keep !== "gramet" && !el("gramet").hidden) hideGramet();
}

// --- Mobiles Bedienfeld (Bottom-Sheet, ein-/ausklappbar) --------------------
function setPanelCollapsed(collapsed) {
  el("panel").classList.toggle("collapsed", collapsed);
  el("paneltoggle").textContent = collapsed ? "▴" : "▾";
  el("paneltoggle").setAttribute("aria-expanded", String(!collapsed));
}
el("paneltoggle").addEventListener("click", () =>
  setPanelCollapsed(!el("panel").classList.contains("collapsed")));

// --- 3D-Ansicht (Cesium, lazy geladen) --------------------------------------
let view3dMod = null;

// Läuft die Ansicht auch an, wenn (noch) keine Trajektorien berechnet sind,
// aber eigene GPX-Tracks hochgeladen wurden?
function view3dAvailable() {
  return !!(state.lastRuns?.runs?.length || state.uploads.size);
}

// Modellorographie am Start für den Höhenabgleich Geoid vs. Ellipsoid;
// die Geländewerte entlang des Pfads liegen im Vertikalprofil-Zustand vor.
// gpx: eigene Tracks (state.uploads) zur Mitanzeige, unabhängig von den
// berechneten Läufen.
function view3dData() {
  const p0 = state.lastRuns?.runs?.[0]?.r.points[0];
  return {
    runs: state.lastRuns?.runs ?? [],
    // Start des gezeigten Laufs, nicht der evtl. schon verschobene Marker
    start: p0 ? { lat: p0.lat, lon: p0.lon } : state.start,
    modelElev: state.altProfile?.runs?.[0]?.terrain?.[0] ?? state.startElevation,
    // Namen aus der GPX-Datei sind Fremddaten und laufen in Cesiums HTML-
    // InfoBox -- hier (einmalig) escapen, roh bleiben sie nur in state.uploads
    // für die 2D-Tooltips, die selbst beim Binden escapen.
    gpx: [...state.uploads.values()].map((u) => ({
      name: escapeHtml(u.name),
      color: u.color,
      lines: u.raw.lines.map((ln) => ({ ...ln, name: ln.name != null ? escapeHtml(ln.name) : null })),
      points: u.raw.points.map((p) => ({ ...p, name: p.name != null ? escapeHtml(p.name) : null })),
    })),
  };
}

function hide3D() {
  el("view3d").hidden = true;
  el("view3dbtn").textContent = "3D-Ansicht";
}

el("view3dbtn").addEventListener("click", async () => {
  if (!el("view3d").hidden) return hide3D();
  if (!view3dAvailable()) return;
  if (WINDOWED) return cockpitWindows.open("trajectories-3d");
  el("view3dbtn").disabled = true;
  setStatus("Lade 3D-Ansicht …");
  try {
    view3dMod ??= await import("./view3d.js");
    // Erst nach dem Laden: ein gescheiterter Import soll nicht das schließen,
    // was gerade zu sehen war.
    closeOtherOverlays("view3d");
    el("view3d").hidden = false;
    await view3dMod.show(view3dData());
    el("view3dbtn").textContent = "3D-Ansicht schließen";
    setStatus("");
  } catch (err) {
    hide3D();
    setStatus(`3D-Ansicht: ${describeModuleLoadError(err)}`, true);
  } finally {
    el("view3dbtn").disabled = false;
  }
});
el("v3d-close").addEventListener("click", hide3D);

// --- GRAMET-Querschnitt (Komponentenbibliothek, lazy geladen) ---------------
// Zeigt das Wetter entlang EINES Pfades — der Trajektorie der aktiven Höhe
// (dieselbe Auswahl, die auch der Live-Scrub bewegt). Anders als der
// Querschnitt oben, der alle Läufe nebeneinander zeigt.
// (`grametMod` ist oben bei den Höhen-Zuständen deklariert, s. dort.)

/** Was an einer Höhe noch vorliegt, aber nicht gezeigt wird ("" = nichts). */
function hiddenLabel(sameHeight, n) {
  if (!n) return "";
  return isRunVariant(sameHeight) ? `weitere${n > 1 ? "" : "r"} ${n > 1 ? "Läufe" : "Lauf"}` : `weitere Methode${n > 1 ? "n" : ""}`;
}

/** Unterscheiden sich die Läufe einer Höhe im Modelllauf (statt der Methode)? */
const isRunVariant = (sameHeight) => new Set(sameHeight.map((r) => r.runSec ?? null)).size > 1;
const variantKey = (r) => `${r.method}|${r.runSec ?? ""}`;

function grametData() {
  const { runs, modelKey, t0Ms, duration, direction } = state.lastRuns;
  // Im Methodenvergleich teilen sich mehrere Läufe eine Höhe — dann der
  // erste (Reihenfolge s. METHODS in config.js); `run.label` nennt die
  // Methode, das Panel zeigt sie im Untertitel. Die übrigen zählt
  // `hiddenMethods` mit, damit nicht unbemerkt bleibt, dass GRAMET nur eine
  // von mehreren teils deutlich auseinanderlaufenden Trajektorien zeigt.
  const sameHeight = runs.filter((x) => x.heightM === activeHeight);
  const run = sameHeight[0] ?? runs[0];
  const hiddenMethods = Math.max(sameHeight.length - 1, 0);
  const hiddenWhat = hiddenLabel(sameHeight, hiddenMethods);
  return { run, modelKey, t0Ms, duration, direction, hiddenMethods, hiddenWhat };
}

/** GRAMET braucht volle Modellsäulen vom Modelllevel-Server -- für Läufe mit
 *  S3-Modellen (ECMWF, GFS) gibt es keins. */
function grametAvailable() {
  return !!state.lastRuns?.runs?.length && !isS3Model(state.lastRuns.modelKey);
}
function syncGrametButton() {
  el("grametbtn").disabled = !grametAvailable();
  el("grametbtn").title = isS3Model(state.lastRuns?.modelKey) ? "GRAMET gibt es nur für die ICON-Modelle" : "";
}

function hideGramet() {
  el("gramet").hidden = true;
  el("grametbtn").textContent = "GRAMET (aktive Höhe)";
  // Schließen gibt den Knopf immer sofort frei -- auch wenn gerade noch ein
  // Öffnen läuft (langsamer/hängender Server-Request beim Laden der Säulen,
  // s. gramet.js `fetchGridForPath`). Sonst bliebe der Knopf bis zum Ende
  // dieser Anfrage (im Extremfall sehr lange) deaktiviert, obwohl das Panel
  // längst zu ist -- einzig eine Neuberechnung setzte ihn bislang unabhängig
  // davon zurück.
  syncGrametButton();
  // Ohne Chart gibt es nichts zu synchronisieren -- und der Kartencursor soll
  // nicht auf eine Strecke zeigen, die niemand mehr gegenüberstellt.
  cursorSync.clearPath();
}

/** Offenes GRAMET nachziehen (Höhenwechsel, Neuberechnung). */
function refreshGramet() {
  cockpitWindows.publish();
  if (grametMod?.isOpen() && grametAvailable()) grametMod.update(grametData());
}

el("grametbtn").addEventListener("click", async () => {
  if (WINDOWED) return cockpitWindows.open("trajectories-gramet");
  if (!el("gramet").hidden) return hideGramet();
  if (!grametAvailable()) return;
  el("grametbtn").disabled = true;
  setStatus("Lade GRAMET …");
  try {
    grametMod ??= await import("./gramet.js");
    grametMod.syncUnits({ height: unitState.height, wind: unitState.wind });
    // Wird das Panel erst NACH einer Parameteränderung geöffnet, hat es den
    // Veraltet-Hinweis noch nicht gesehen — hier nachziehen, bevor der
    // (langsamere) Datenabruf läuft.
    grametMod.setStale(stale);
    closeOtherOverlays("gramet"); // s. o.: erst nach dem Laden
    await grametMod.show(grametData());
    // Während des (evtl. langsamen) Ladens kann das Panel über hideGramet()
    // bereits wieder geschlossen worden sein (× im Panel oder erneuter Klick)
    // -- dann nicht den Schließen-Text nachträglich wieder aufsetzen.
    if (!el("gramet").hidden) {
      el("grametbtn").textContent = "GRAMET schließen";
      setStatus("");
    }
  } catch (err) {
    hideGramet();
    setStatus(`GRAMET: ${describeModuleLoadError(err)}`, true);
  } finally {
    syncGrametButton();
  }
});
// Die Web Component meldet ihren eigenen ×-Knopf nach außen (composed).
el("gramet").addEventListener("close", hideGramet);

// --- Vertikalprofil (Komponentenbibliothek, lazy geladen) -------------------
// Zeigt alle Wetterparameter exakt auf Höhe EINER Trajektorie — der der
// aktiven Höhe (dieselbe Auswahl, die auch der Live-Scrub bewegt und die
// GRAMET oben nutzt) — statt wie früher (`crosssection.js`) alle Läufe
// gestapelt mit nur Höhe/Gelände. (`altProfileMod` ist oben bei den
// Höhen-Zuständen deklariert, s. dort.)

/** Zeigt die Methodenauswahl im Panel-Kopf etwas Sinnvolles zur Wahl an --
 *  nur relevant, wenn an der aktiven Höhe wirklich mehr als eine Methode
 *  vorliegt, und nur für Nutzer, die das auch sehen wollen (Expertenmodus)
 *  oder gerade konkret einen Methodenvergleich fahren. */
function altProfilePickerVisible(sameHeight) {
  return sameHeight.length > 1 && (el("expertmode").checked || !!state.altProfile?.overlay);
}

function altProfileData() {
  if (!state.altProfile) return null;
  const { runs, t0Ms, direction } = state.altProfile;
  // Im Methodenvergleich teilen sich mehrere Läufe eine Höhe — ohne manuelle
  // Auswahl (s. `altProfileMethodOverride`/`syncAltProfileMethodSelect()`)
  // zeigt das Panel die höchste Priorität (Reihenfolge s. METHODS in
  // config.js), Rest zählt `hiddenMethods` (gleiches Muster wie `grametData()`
  // oben) -- aber nur, wenn keine Auswahl angeboten wird; die macht die
  // übrigen Methoden schon selbst sichtbar.
  const sameHeight = runs.filter((x) => x.heightM === activeHeight);
  const picked = sameHeight.find((r) => variantKey(r) === altProfileMethodOverride);
  const run = picked ?? sameHeight[0] ?? runs[0];
  if (!run) return null;
  const hiddenMethods = altProfilePickerVisible(sameHeight) ? 0 : Math.max(sameHeight.length - 1, 0);
  const hiddenWhat = hiddenLabel(sameHeight, hiddenMethods);
  return { run, t0Ms, direction, hiddenMethods, hiddenWhat, metExtras: el("metextras").checked };
}

/** Methodenauswahl im Panel-Kopf: nur bei mehreren Methoden an der aktiven
 *  Höhe UND (Expertenmodus oder laufendem Methodenvergleich) sichtbar --
 *  s. `altProfilePickerVisible()`. */
function syncAltProfileMethodSelect() {
  const sel = el("altprofile-method");
  const sameHeight = (state.altProfile?.runs ?? []).filter((r) => r.heightM === activeHeight);
  const show = altProfilePickerVisible(sameHeight);
  sel.hidden = !show;
  if (!show) return;
  const html = sameHeight
    .map((r) => `<option value="${variantKey(r)}">${isRunVariant(sameHeight)
      ? `Lauf ${fmtRun(r.runSec)}` : METHODS.find((m) => m.key === r.method)?.label ?? r.method}</option>`)
    .join("");
  if (sel.innerHTML !== html) sel.innerHTML = html;
  const current = sameHeight.some((r) => variantKey(r) === altProfileMethodOverride)
    ? altProfileMethodOverride
    : variantKey(sameHeight[0]);
  sel.value = current;
}
el("altprofile-method").addEventListener("change", (e) => {
  altProfileMethodOverride = e.target.value;
  refreshAltProfile();
});

function hideAltProfile() {
  el("altprofile").hidden = true;
  el("altprofilebtn").textContent = "Trajektorienverlauf (aktive Höhe)";
  // Schließen gibt den Knopf immer sofort frei -- auch wenn gerade noch ein
  // Öffnen läuft (langsamer Mapterhorn-Abruf, s. altitudeprofile.js
  // `fetchTerrainProfile`). Gleiche Begründung wie `hideGramet()` oben.
  el("altprofilebtn").disabled = false;
  // Ohne Chart gibt es nichts zu synchronisieren -- und der Kartencursor soll
  // nicht auf eine Strecke zeigen, die niemand mehr gegenüberstellt.
  cursorSync.clearPath();
}

/** Offenes Vertikalprofil nachziehen (Höhenwechsel, Neuberechnung). */
function refreshAltProfile() {
  cockpitWindows.publish();
  if (altProfileMod?.isOpen() && state.altProfile?.runs?.length) altProfileMod.update(altProfileData());
}

el("altprofilebtn").addEventListener("click", async () => {
  if (WINDOWED) return cockpitWindows.open("trajectories-verlauf");
  if (!el("altprofile").hidden) return hideAltProfile();
  if (!state.altProfile?.runs?.length) return;
  el("altprofilebtn").disabled = true;
  setStatus("Lade Trajektorienverlauf …");
  try {
    altProfileMod ??= await import("./altitudeprofile.js");
    altProfileMod.bindControls();
    // Wird das Panel erst NACH einer Parameteränderung geöffnet, hat es den
    // Veraltet-Hinweis noch nicht gesehen — hier nachziehen, bevor der
    // (evtl. langsamere) Mapterhorn-Abruf läuft.
    altProfileMod.setStale(stale);
    closeOtherOverlays("altprofile"); // s. o.: erst nach dem Laden
    await altProfileMod.show(altProfileData()); // setzt `hidden = false` selbst (s. dort)
    // Während des (evtl. langsamen) Ladens kann das Panel über hideAltProfile()
    // bereits wieder geschlossen worden sein (× im Panel oder erneuter Klick)
    // -- dann nicht den Schließen-Text nachträglich wieder aufsetzen.
    if (!el("altprofile").hidden) {
      el("altprofilebtn").textContent = "Trajektorienverlauf schließen";
      setStatus("");
    }
  } catch (err) {
    hideAltProfile();
    setStatus(`Trajektorienverlauf: ${describeModuleLoadError(err)}`, true);
  } finally {
    el("altprofilebtn").disabled = false;
  }
});
el("altprofile-close").addEventListener("click", hideAltProfile);
window.addEventListener("resize", () => {
  if (altProfileMod?.isOpen()) altProfileMod.syncUnits(); // re-layout, s. dort
});

// Angedocktes GRAMET (s. src/gramet.js): die Karte bleibt sichtbar, aber der
// untere Streifen gehört jetzt dem Panel. Beim Öffnen und beim Umschalten den
// gezeigten Lauf in das einpassen, was von der Karte übrig bleibt -- beim
// Ziehen an der Höhe dagegen nicht, sonst spränge der Ausschnitt dauernd.
el("gramet").addEventListener("grametlayout", (e) => {
  if (e.detail.docked && e.detail.reason !== "resize") fitActiveRunToFreeMap();
});

// --- Synchronisierte Positionsanzeige auf der Karte -------------------------
// Gegenstück zum Cursor im GRAMET (s. src/cursorsync.js): der Zeiger über der
// Trajektorie setzt die Position im Chart, und was das Chart meldet, landet
// hier als Marke auf der Linie.

// Trefferradius um die Trajektorie in Bildschirmpixeln.
const CURSOR_HIT_PX = 20;

let cursorMarker = null;
let projCache = null;
let hoverPt = null, hoverQueued = false;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Liegt dieser Lauf auf der Karte? Verglichen wird das Ergebnis `r`: der
 *  Trajektorienverlauf arbeitet auf Kopien der Läufe (s. state.altProfile). */
const isShownRun = (run) => !!state.lastRuns?.runs?.some((x) => x.r === run.r);

/** Wegpunkte der aktiven Pfad-Session in Layer-Pixeln, gecacht. Der Schlüssel
 *  aus Zoom und Pixelursprung deckt alles ab, was die Projektion verschieben
 *  kann -- billiger und lückenloser, als die passenden Kartenereignisse
 *  einzeln abzufangen. */
function projectedPath() {
  const path = cursorSync.getPath();
  // Nur synchronisieren, solange der Lauf, den das GRAMET zeigt, auch auf der
  // Karte liegt: nach einer Neuberechnung zeichnet die Karte schon die neuen
  // Linien, während das Panel bis zum nächsten `refreshGramet()` noch die
  // alten zeigt -- der Cursor zeigte dann irgendwohin.
  if (!path || !isShownRun(path.run)) return null;
  const o = map.getPixelOrigin();
  const key = `${map.getZoom()}|${o.x}|${o.y}`;
  if (projCache?.path !== path || projCache.key !== key) {
    projCache = { path, key, pts: path.waypoints.map((w) => map.latLngToLayerPoint([w.lat, w.lon])) };
  }
  return projCache;
}

/** Wegposition unter dem Zeiger: nächstliegendes Segment in Pixeln gesucht.
 *  An echten Selbstkreuzungen bleibt die Zuordnung mehrdeutig -- im Bild sind
 *  die Punkte dort schlicht derselbe --, in Pixeln getrennt ist aber das
 *  Beste, was ohne Zusatzangaben geht. Die Gegenrichtung ist eindeutig. */
function posUnderPointer(pt) {
  const proj = projectedPath();
  if (!proj || !pt) return null;
  const { pts, path } = proj;
  let best = Infinity, bi = -1, bf = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const f = len2 > 0 ? clamp01(((pt.x - a.x) * dx + (pt.y - a.y) * dy) / len2) : 0;
    const ex = a.x + f * dx - pt.x, ey = a.y + f * dy - pt.y;
    const d2 = ex * ex + ey * ey;
    if (d2 < best) { best = d2; bi = i; bf = f; }
  }
  if (bi < 0 || best > CURSOR_HIT_PX * CURSOR_HIT_PX) return null;
  return path.pos[bi - 1] + bf * (path.pos[bi] - path.pos[bi - 1]);
}

// Zeigerbewegungen kommen häufiger als Bilder -- die Segmentsuche läuft
// höchstens einmal je Frame.
map.on("mousemove", (e) => {
  // Ohne offenes GRAMET gibt es keine Strecke, auf die sich etwas beziehen
  // ließe -- dann gar nicht erst einen Frame dafür anfordern.
  if (!cursorSync.getPath()) return;
  hoverPt = e.layerPoint;
  if (hoverQueued) return;
  hoverQueued = true;
  requestAnimationFrame(() => {
    hoverQueued = false;
    cursorSync.setCursor(posUnderPointer(hoverPt), "map");
  });
});
map.on("mouseout", () => cursorSync.setCursor(null, "map"));

function ensureCursorMarker() {
  if (cursorMarker) return cursorMarker;
  cursorMarker = L.circleMarker([0, 0], {
    radius: 6, weight: 2, color: "#0b0b0b", fillColor: "#ffffff", fillOpacity: 1,
    // Nicht anfassbar: die Marke liegt genau dort, wo die Treffersuche sucht,
    // und dürfte ihr nicht die Zeigerereignisse wegnehmen.
    interactive: false,
  }).bindTooltip("", {
    permanent: true, direction: "top", offset: [0, -8], className: "gm-cursor-tip",
  });
  return cursorMarker;
}

cursorSync.subscribe(({ at }) => {
  const container = map.getContainer();
  if (!at || !Number.isFinite(at.lat) || !Number.isFinite(at.lon)) {
    cursorMarker?.remove();
    container.classList.remove("gm-sync");
    return;
  }
  const marker = ensureCursorMarker();
  marker.setLatLng([at.lat, at.lon]);
  marker.setStyle({ fillColor: cursorSync.getPath()?.run?.color || "#ffffff" });
  if (!map.hasLayer(marker)) marker.addTo(map);
  // Nach einer Neuberechnung liegen frische Linien über der Marke.
  marker.bringToFront();
  const z = Number.isFinite(at.z) ? ` · ${fmtHeight(at.z)} NN` : "";
  marker.setTooltipContent(`${fmtTime(at.t * 1000)}${z}`);
  // Die Sticky-Tooltips der Linien und Marken sagen daneben dasselbe noch
  // einmal -- solange die Synchronisierung läuft, bleiben sie weg (s. CSS).
  container.classList.add("gm-sync");
});

// --- cockpit-Panel ohne Karte (?nomap=1): Läufe in der cockpit-Karte -------
// Siehe cockpitMap.js. Läufe und GPX-Tracks als schlanke Struktur; Tooltips
// und Popups fertig formatiert (Einheiten dieses Panels).
cockpitMap = initCockpitMap({
  cursorSync,
  pathIsCurrent: (path) => isShownRun(path.run),
  cursorLabel: (at) => `${fmtTime(at.t * 1000)}${Number.isFinite(at.z) ? ` · ${fmtHeight(at.z)} NN` : ""}`,
  buildData() {
    const rd = (x) => Math.round(x * 1e5) / 1e5;
    const runs = (state.lastRuns?.runs ?? []).filter((run) => run.r.points.length > 1).map((run) => ({
      label: run.label,
      color: run.color,
      dash: run.dash || null,
      visible: run.visible !== false,
      points: run.r.points.map((p) => [rd(p.lat), rd(p.lon), p.tMs]),
      markers: run.r.markers.map((m) => ({
        lat: rd(m.lat), lon: rd(m.lon), tip: markerTipHtml(m, run.label), popup: markerPopupHtml(m, run.label),
      })),
    }));
    const gpx = [...state.uploads.values()].map((u) => ({
      name: escapeHtml(u.name),
      color: u.color,
      lines: u.raw.lines.map((ln) => ({ name: escapeHtml(ln.name || u.name), points: ln.points.map((p) => [rd(p.lat), rd(p.lon)]) })),
      points: u.raw.points.map((p) => ({ lat: rd(p.lat), lon: rd(p.lon), name: escapeHtml(p.name || u.name) })),
    }));
    return runs.length || gpx.length ? { v: 1, runs, gpx } : null;
  },
});

// --- cockpit: GRAMET, Trajektorienverlauf und 3D als eigene Fenster ---------
// Siehe cockpitWindows.js. Die Auswahlfelder des Verlaufs (Höhe, Methode)
// führt weiter das Panel, das Fenster spiegelt sie nur.
cockpitWindows = initCockpitWindows({
  cursorSync,
  currentRuns: () => state.lastRuns?.runs ?? [],
  direction: () => state.lastRuns?.direction ?? 1,
  onSelect(id, value) {
    if (!["altprofile-height", "altprofile-method"].includes(id)) return;
    el(id).value = value;
    el(id).dispatchEvent(new Event("change"));
  },
  onMetExtras: () => el("altprofile").dispatchEvent(new CustomEvent("enablemetextras")),
  snapshot(views) {
    const hasRuns = !!state.lastRuns?.runs?.length;
    const pack = (data) => data && { ...data, run: runForWindow(data.run) };
    const select = (sel) => ({
      options: [...sel.options].map((o) => ({ value: o.value, label: o.textContent })), value: sel.value, hidden: sel.hidden,
    });
    return {
      hasRuns,
      stale,
      units: { height: unitState.height, wind: unitState.wind },
      gramet: hasRuns && grametAvailable() ? pack(grametData()) : null,
      altprofile: hasRuns ? pack(altProfileData()) : null,
      view3d: views.has("view3d") && view3dAvailable() ? view3dForWindow(view3dData()) : null,
      heights: select(el("altprofile-height")),
      methods: select(el("altprofile-method")),
    };
  },
});
if (WINDOWED) {
  for (const id of ["grametbtn", "altprofilebtn", "view3dbtn"]) el(id).textContent += " ⧉";
}

/** Den Lauf, den das GRAMET zeigt, in den nicht verdeckten Teil der Karte
 *  einpassen. Die Verdeckung wird aus den tatsächlichen Rechtecken gemessen
 *  statt aus den CSS-Breakpoints nachgebaut -- so stimmt sie auch im
 *  Bottom-Sheet-Layout, und die Schwelle bleibt an einer Stelle (im CSS). */
function fitActiveRunToFreeMap() {
  if (!state.lastRuns?.runs?.length) return;
  const pts = grametData().run.r.points.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  if (pts.length < 2) return;

  const vw = window.innerWidth, vh = window.innerHeight;
  const gm = el("gramet").getBoundingClientRect();
  // Nur was wirklich als Streifen unten anliegt, ist ein Dock: in der
  // Vollansicht (und mobil) deckt das Panel die ganze Fläche -- dann gibt es
  // keinen freien Ausschnitt, in den sich etwas einpassen ließe.
  const bottomPad = gm.top > vh / 3 ? Math.max(0, vh - gm.top) : 0;
  if (!bottomPad) return;
  const pnl = el("panel").getBoundingClientRect();
  const rightPad = pnl.left > vw / 2 ? Math.max(0, vw - pnl.left) : 0;
  // Bleibt zu wenig übrig, ist jede Einpassung Unsinn (Leaflet rechnet sich
  // bei negativem Restraum in absurde Zoomstufen).
  if (vh - bottomPad < 160 || vw - rightPad < 160) return;

  map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lon])), {
    paddingTopLeft: [20, 20],
    paddingBottomRight: [rightPad + 20, bottomPad + 20],
    maxZoom: 12,
  });
}

// --- Export (GeoJSON / GPX / KML) -------------------------------------------
const DOWNLOAD_FORMATS = {
  geojson: { ext: "geojson", type: "application/geo+json", build: (d) => JSON.stringify(buildGeoJSON(d)) },
  gpx: { ext: "gpx", type: "application/gpx+xml", build: buildGPX },
  kml: { ext: "kml", type: "application/vnd.google-earth.kml+xml", build: buildKML },
};

/** Ortsname aus dem Suchfeld (Stand beim Rechnen) fürs Dateinamen-Slug, wenn
 *  dort tatsächlich ein gesuchter/gewählter Ort steht (nicht nur eine eingetippte Koordinate oder
 *  leer) — sonst die Startkoordinate des Laufs (nicht die evtl. inzwischen
 *  verschobene Markerposition, damit der Name zu den heruntergeladenen Daten
 *  passt). */
function downloadPlaceSlug({ runs, placeName: raw = "" }) {
  const name = raw && !raw.startsWith("Koordinate") ? raw.split(",")[0].trim() : "";
  if (name) {
    const slug = name.normalize("NFKD").replace(/\p{Diacritic}/gu, "")
      .replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    if (slug) return slug;
  }
  const p0 = runs[0]?.r.points[0];
  if (!p0) return "";
  const ns = p0.lat >= 0 ? "N" : "S";
  const ew = p0.lon >= 0 ? "E" : "W";
  return `${Math.abs(p0.lat).toFixed(3)}${ns}${Math.abs(p0.lon).toFixed(3)}${ew}`;
}

el("download").addEventListener("click", () => {
  if (!state.lastRuns) return;
  const fmt = DOWNLOAD_FORMATS[el("downloadfmt").value] ?? DOWNLOAD_FORMATS.geojson;
  const blob = new Blob([fmt.build(state.lastRuns)], { type: fmt.type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  const stamp = new Date(state.lastRuns.t0Ms).toISOString().slice(0, 16)
    .replace(/[-:]/g, "").replace("T", "_");
  const dir = state.lastRuns.direction > 0 ? "vw" : "rw";
  const place = downloadPlaceSlug(state.lastRuns);
  a.download = `trajektorien_${state.lastRuns.modelKey}_${dir}_${place}_${stamp}Z.${fmt.ext}`;
  a.click();
  URL.revokeObjectURL(a.href);
});

/** Trackname mit Start- und Zielhöhe (AMSL, in Metern wie die Höhenwerte in
 *  der Datei). Vorwärts: Start → Ziel; rückwärts: Ankunft ← Herkunft. */
function trackName({ r, label }, direction) {
  const m = (z) => Number.isFinite(z) ? `${Math.round(z)} m` : "?";
  const z0 = m(r.points[0]?.z);
  const zEnd = m(r.points.at(-1)?.z);
  return direction > 0
    ? `${label} · Start ${z0} → Ziel ${zEnd}`
    : `${label} · Ziel ${z0} ← Herkunft ${zEnd}`;
}

function buildGeoJSON({ runs, modelKey, mode, t0Ms, duration, direction }) {
  const rd = (x) => Math.round(x * 1e5) / 1e5;
  const round1 = (x) => Number.isFinite(x) ? Math.round(x * 10) / 10 : null;
  const iso = (ms) => new Date(ms).toISOString();
  const coord = (p) => Number.isFinite(p.z)
    ? [rd(p.lon), rd(p.lat), Math.round(p.z)]
    : [rd(p.lon), rd(p.lat)];
  const features = [];
  for (const { r, color, label, heightM, method, runSec } of runs) {
    features.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: r.points.map(coord) },
      properties: {
        kind: "trajectory",
        label,
        start_height_m: heightM,
        height_reference: mode,
        vertical_motion: method,
        model: modelKey,
        model_run: runSec ? iso(runSec * 1000) : null,
        direction: direction > 0 ? "forward" : "backward",
        start_time: iso(t0Ms),
        end_time: iso(r.points.at(-1).tMs),
        duration_requested_h: duration,
        status: r.status,
        stop_reason: r.reason,
        color,
        stroke: color,
        "stroke-width": 2,
        times: r.points.map((p) => iso(p.tMs)),
      },
    });
    for (const m of r.markers) {
      const spd = Math.hypot(m.u, m.v) * 3.6;
      const dir = (Math.atan2(-m.u, -m.v) * 180 / Math.PI + 360) % 360;
      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: coord(m) },
        properties: {
          kind: "marker",
          label,
          time: iso(m.tMs),
          height_amsl_m: Number.isFinite(m.z) ? Math.round(m.z) : null,
          height_agl_m: Number.isFinite(m.heightAglM) ? Math.round(m.heightAglM) : null,
          wind_speed_kmh: Math.round(spd),
          wind_direction_deg: Math.round(dir),
          color,
          "marker-color": color,
          ...(Number.isFinite(m.w) ? { vertical_velocity_ms: round1(m.w) } : {}),
          ...(m.met ? {
            temperature_c: round1(m.met.t),
            dewpoint_c: round1(m.met.td),
            relative_humidity_pct: Number.isFinite(m.met.rh) ? Math.round(m.met.rh) : null,
            pressure_hpa: round1(m.met.p),
            cloud_cover_pct: Number.isFinite(m.met.clc) ? Math.round(m.met.clc) : null,
            weather_code: Number.isFinite(m.met.ww) ? m.met.ww : null,
            // Am Boden unter der Marke: damit ist Schneeregen nachvollziehbar
            ...(Number.isFinite(m.met.t2m) && Number.isFinite(m.met.rh2m) ? {
              temperature_2m_c: round1(m.met.t2m),
              relative_humidity_2m_pct: Math.round(m.met.rh2m),
            } : {}),
          } : {}),
        },
      });
    }
  }
  return { type: "FeatureCollection", features };
}

/** GPX 1.1 — jede Trajektorie als eigener <trk> mit Farbe (gpx_style-Extension,
 *  Hex; zusätzlich Garmins gpxx:DisplayColor als nächster Standardname). */
function buildGPX({ runs, modelKey, t0Ms, direction }) {
  const iso = (ms) => new Date(ms).toISOString();
  const out = gpxHeader(`Trajektorien ${modelKey}`, iso(t0Ms));
  for (const run of runs) {
    out.push("  <trk>");
    out.push(`    <name>${xmlEsc(trackName(run, direction))}</name>`);
    out.push(...gpxTrackColor(run.color));
    out.push("    <trkseg>");
    for (const p of run.r.points) {
      const ele = Number.isFinite(p.z) ? `<ele>${Math.round(p.z)}</ele>` : "";
      out.push(`      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">${ele}<time>${iso(p.tMs)}</time></trkpt>`);
    }
    out.push("    </trkseg>");
    out.push("  </trk>");
  }
  out.push("</gpx>");
  return out.join("\n");
}

/** KML — jede Trajektorie als eigenes Placemark mit eigenem LineStyle (Farbe
 *  als aabbggrr). Höhen absolut (AMSL); tessellate für saubere Bodenprojektion. */
function buildKML({ runs, modelKey, direction }) {
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2">',
    "  <Document>",
    `    <name>Trajektorien ${xmlEsc(modelKey)}</name>`,
  ];
  for (const run of runs) {
    const { coords, has3d } = kmlCoords(run.r.points);
    out.push("    <Placemark>");
    out.push(`      <name>${xmlEsc(trackName(run, direction))}</name>`);
    out.push(`      <Style><LineStyle><color>${kmlColor(run.color)}</color><width>3</width></LineStyle></Style>`);
    out.push("      <LineString>");
    out.push(`        <altitudeMode>${has3d ? "absolute" : "clampToGround"}</altitudeMode>`);
    out.push("        <tessellate>1</tessellate>");
    out.push(`        <coordinates>${coords}</coordinates>`);
    out.push("      </LineString>");
    out.push("    </Placemark>");
  }
  out.push("  </Document>", "</kml>");
  return out.join("\n");
}

// --- Helfer -----------------------------------------------------------------
function colorFor(heightM) {
  return heightColors.get(heightM) || "#0b0b0b";
}

function fmtTime(ms) {
  const d = new Date(ms);
  return d.toISOString().slice(0, 16).replace("T", " ") + "Z";
}

// WMO-Wettercode (WW, Open-Meteo weather_code) -> METAR-artiges Kürzel für
// die Popup-Anzeige. Der Export behält bewusst die Schlüsselzahl (eindeutig,
// werkzeugübergreifend auswertbar) -- das Kürzel ist reine Lesehilfe hier.
const WW_METAR = {
  0: "–", 1: "–", 2: "–", 3: "–",
  45: "FG", 48: "FZFG",
  51: "-DZ", 53: "DZ", 55: "+DZ",
  56: "-FZDZ", 57: "+FZDZ",
  61: "-RA", 63: "RA", 65: "+RA",
  66: "-FZRA", 67: "+FZRA",
  71: "-SN", 73: "SN", 75: "+SN",
  77: "SG",
  80: "-SHRA", 81: "SHRA", 82: "+SHRA",
  85: "-SHSN", 86: "+SHSN",
  95: "TS",
  96: "TSGR", 99: "+TSGR",
};

/** Kürzel samt Schneeregen (T/RH in 2 m, meteokit/precipphase); weicht es vom
 *  Modellcode ab, steht dessen Kürzel dahinter. */
function fmtWw(met) {
  const fromCode = WW_METAR[met.ww] ?? `WW ${met.ww}`;
  const wx = sleetMetar(fromCode, met.ww, met);
  return wx === fromCode ? wx : `${wx} (Modell: ${fromCode})`;
}

function setStatus(msg, isError = false) {
  el("status").textContent = msg;
  el("status").className = isError ? "error" : "";
}

// Nach einem Deploy verweisen alte Tabs noch auf inzwischen gelöschte
// Chunk-Dateien (Vite-Hashes) -- der dynamische Import schlägt dann fehl.
// Browser formulieren das unterschiedlich, daher robust auf Stichwörter prüfen.
function isStaleChunkError(err) {
  return /dynamically imported module|error loading dynamically imported module|importing a module script failed/i
    .test(err?.message ?? "");
}

function describeModuleLoadError(err) {
  return isStaleChunkError(err)
    ? "Es gibt eine neue Version der App -- bitte Seite neu laden (F5)."
    : err.message;
}

loadMeta();

// Kontext-Sync mit den anderen Tools (nur unter cockpit.wetterheidi.de aktiv)
// Modell und Einheiten von der cockpit-Hülle (nur eingebettet)
initCockpitPrefs();
cockpit = initCockpitSync({
  map,
  getStart: () => state.start,
  setStart: (lat, lon) => setStart(lat, lon),
  hasRuns: () => !!state.lastRuns?.runs?.length,
});
