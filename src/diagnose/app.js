// Hindcast-/Diagnoseseite: gefahrene Strecke (GPX) gegen die reine
// Modellwind-Trajektorie mit denselben Zeiten und Höhen.
//
// Rechenkern ist bewusst derselbe wie auf der Vorhersageseite (WindField aus
// src/windfield.js, Petterssen aus src/integrator.js) -- geprüft wird so die
// App selbst, nicht ein Nachbau. Nur die Zielhöhe ist hier keine konstante
// Fläche, sondern folgt dem GPS-Höhenprofil (computeAlongProfile).

import { API_BASE, MODELS } from "../config.js";
import { getApiSources, onApiSourceChange } from "meteokit/apifetch";
import { WindField } from "../windfield.js";
import { listRuns, fmtRun } from "../modelruns.js";
import { computeAlongProfile } from "../integrator.js";
import {
  unitState, setUnits, fmtHeight, windToDisplay, windUnit, distToDisplay, distUnit,
} from "../units.js";
import { probeArchive, bboxCenter } from "./archive.js";
import { PressureField, PL_MODELS, probePressureModel } from "./pressurefield.js";
import { HINDCAST_FORMATS, isHindcastGeoJSON, parseHindcastGeoJSON } from "./export.js";
import { saveBlob } from "../geoexport.js";
import * as cursorSync from "../cursorsync.js";
import {
  parseTrackGPX, detectFlight, obsVel, dist, speedDir, diagStats, angleDiff,
  looksLikePressureAltitude, pressureAtPressureAltitude, heightsFromPressureAltitude, leadSeries,
} from "./track.js";
import {
  Chart, LineController, LineElement, PointElement, LinearScale, CategoryScale, Legend, Tooltip,
} from "chart.js";

/** Vorzeichenbehaftete, um 0 gespreizte Achse (asinh): bis etwa ±DIR_LIN°
 *  linear, darüber logarithmisch gestaucht. Ein echter Logarithmus scheidet
 *  aus, weil die Richtungsabweichung 0 und negativ sein kann. */
const DIR_LIN = 10;
class AsinhScale extends LinearScale {
  static id = "asinh";
  static defaults = LinearScale.defaults;
  buildTicks() {
    return (this.ticks = this.options.tickValues.map((value) => ({ value })));
  }
  getPixelForValue(v) {
    if (v === null || !Number.isFinite(+v)) return NaN;
    const a = Math.asinh(this.min / DIR_LIN), b = Math.asinh(this.max / DIR_LIN);
    return this.getPixelForDecimal((Math.asinh(v / DIR_LIN) - a) / (b - a));
  }
  getValueForPixel(px) {
    const a = Math.asinh(this.min / DIR_LIN), b = Math.asinh(this.max / DIR_LIN);
    return DIR_LIN * Math.sinh(a + this.getDecimalForPixel(px) * (b - a));
  }
}

Chart.register(LineController, LineElement, PointElement, LinearScale, AsinhScale, CategoryScale, Legend, Tooltip);

/* global L */

const el = (id) => document.getElementById(id);
const D2R = Math.PI / 180;
const R = 6371000;

// GPS = Wirklichkeit, daher neutral dunkel und durchgezogen; Modelle farbig
// und gestrichelt (Strichmuster als Zweitkodierung neben der Farbe).
// Palette mit dem dataviz-Validator geprüft (CVD/Normalsicht bestanden).
const GPS_COLOR = "#1f2933";
const MODEL_STYLE = {
  icon_d2: { color: "#d55181", dash: "10 6" },
  icon_eu: { color: "#c98500", dash: "4 6" },
  icon_global: { color: "#4a3aa7", dash: "14 4 3 4" },
};
const MODEL_ORDER = ["icon_d2", "icon_eu", "icon_global"];
// GPS-Kurs: unter DIR_MIN_SPD reines Rauschen (ausgeblendet), bis
// DIR_SURE_SPD unsicher (blass gezeichnet), darüber belastbar.
const DIR_MIN_SPD = 1.5;
const DIR_SURE_SPD = 3;
const FAINT = 0.25;
/** "#rrggbb" -> rgba mit Deckkraft a. */
function fade(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
const SHORT = { icon_d2: "ICON-D2", icon_eu: "ICON-EU", icon_global: "ICON Global" };
// Spaltenköpfe der Kennzahlen-Tabelle (schmales Panel).
const TINY = { icon_d2: "D2", icon_eu: "EU", icon_global: "Global" };

// Spuren („Serien“): die Modelllevel-Modelle oben plus das Vergleichsmodell
// auf Druckflächen (Schlüssel "pl"). Alles Zeichnen läuft über series(k),
// nicht über die Modelltabellen -- so kommen später weitere Spuren (z. B.
// einzelne Modellläufe) ohne Umbau hinzu. Grün + gepunktet hebt die
// Druckflächen-Spur von allen Modelllevel-Spuren ab (Farbe aus der
// validierten SERIES_COLORS-Palette der Vorhersageseite).
const PL_STYLE = { color: "#008300", dash: "2 5", dot: true };
function plDef(model) {
  const m = PL_MODELS[model];
  return {
    short: `${m.label} (Druckfl.)`, tiny: `${m.tiny}·p`, ...PL_STYLE,
    legend: `Druckflächen ${m.label} (Open-Meteo)`, csv: `pl_${model}`,
  };
}
// Einzelne Modellläufe: Schlüssel "icon_d2@<Initialisierung in s>", in Dateien
// "icon_d2_lauf_20261219T06Z". Farbton = Modell, Helligkeit = Alter des Laufs
// (dunkel = neu), durchgezogen und dünn im Unterschied zur gestrichelten Spur
// aus den jüngsten Läufen.
const runKey = (model, sec) => `${model}@${sec}`;
const runCsv = (model, sec) => `${model}_lauf_${new Date(sec * 1000).toISOString().slice(0, 13).replace(/-/g, "")}Z`;
function parseRunKey(k) {
  let m = /^(icon_\w+?)@(\d+)$/.exec(k || "");
  if (m && MODELS[m[1]]) return { model: m[1], runSec: +m[2] };
  m = /^(icon_\w+?)_lauf_(\d{4})(\d\d)(\d\d)T(\d\d)Z$/.exec(k || "");
  if (m && MODELS[m[1]]) return { model: m[1], runSec: Date.UTC(+m[2], m[3] - 1, +m[4], +m[5]) / 1000 };
  return null;
}
/** Hex-Farbe mit Schwarz (t < 0) bzw. Weiß (t > 0) mischen. */
function shade(hex, t) {
  const n = parseInt(hex.slice(1), 16), to = t < 0 ? 0 : 255, a = Math.abs(t);
  return `#${[n >> 16, (n >> 8) & 255, n & 255]
    .map((c) => Math.round(c + (to - c) * a).toString(16).padStart(2, "0")).join("")}`;
}
/** rank/n: Platz des Laufs unter den gewählten dieses Modells (0 = neuester). */
function runDef({ model, runSec }, rank = 0, n = 1) {
  const t = fmtRun(runSec);
  return {
    short: `${SHORT[model]} Lauf ${t}`, tiny: `${TINY[model]} ${t.slice(0, 3)}/${t.slice(7, 9)}Z`,
    color: shade(MODEL_STYLE[model].color, n > 1 ? -0.35 + (0.85 * rank) / (n - 1) : 0),
    dash: "1 0", solid: true, legend: `Lauf ${t} ${SHORT[model]}`, csv: runCsv(model, runSec), model, runSec,
  };
}
function baseSeries(k) {
  const run = parseRunKey(k);
  if (run) return runDef(run);
  if (k === "pl") return plDef(plState.model);
  return { short: SHORT[k], tiny: TINY[k], ...MODEL_STYLE[k], legend: `Modellspur ${SHORT[k]}`, csv: k };
}
/** Darstellung einer Spur -- bei vorhandenem Ergebnis so, wie gerechnet. */
const series = (k) => state.results?.defs?.[k] || baseSeries(k);
const chipClass = (k) => `chip ${series(k).dot ? "dot" : series(k).solid ? "solid" : "dash"}`;
// Bei einer GPS-Höhe unter dem geglätteten Modellgelände (Start/Landung im
// Tal, Mittelgebirge im Global-Modell) meldet WindField diesen Fehler --
// hier wird dann das unterste Modelllevel genommen statt abzubrechen.
const BELOW_GROUND = /Gelände über Zielhöhe/;
const PRESSURE_BELOW_GROUND = /schneidet das Gelände/;

// --- Einstellungen (nur Komfort) --------------------------------------------
const STORAGE_KEY = "diagnoseSettings";
let saved = {};
try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {}; } catch { /* egal */ }
// Einheiten: eigene Wahl der Diagnoseseite, sonst die der Vorhersageseite
// übernehmen (gleicher Browser, gleiche Nutzerin -- meist gleiche Gewohnheit).
let forecastUnits = {};
try { forecastUnits = JSON.parse(localStorage.getItem("trajectories.settings.v1"))?.units || {}; } catch { /* egal */ }
setUnits({ ...forecastUnits, ...saved.units });
let panelW = 400; // Breite des Bedienfelds am Desktop, s. „Bedienfeld“ unten
function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      models: [...selected], showArrows: el("showArrows").checked, downloadFmt: el("downloadfmt").value, baseLayer: activeBaseLayer,
      pl: { on: plState.on, model: plState.model },
      units: { ...unitState }, panelWidth: panelW,
    }));
  } catch { /* Speichern ist Komfort, nie Fehlerquelle */ }
}

// --- Karte ------------------------------------------------------------------
const map = L.map("map", { center: [48.5, 11], zoom: 7 });
const baseLayers = {
  "OpenStreetMap": L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    subdomains: ["a", "b", "c"],
  }),
  "Esri Satellit (hybrid)": L.layerGroup([
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19 }),
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19, pane: "overlayPane", zIndex: 2,
    }),
  ], { attribution: "© Esri, USDA, USGS © OpenStreetMap contributors, and the GIS user community" }),
};
let activeBaseLayer = baseLayers[saved.baseLayer] ? saved.baseLayer : "OpenStreetMap";
baseLayers[activeBaseLayer].addTo(map);
map.on("baselayerchange", (e) => { activeBaseLayer = e.name; persist(); });
L.control.scale({ imperial: false }).addTo(map);

const gpsLayer = L.layerGroup().addTo(map);
const cursorLayer = L.layerGroup().addTo(map);
const modelLayers = {}; // Spur -> {track, arrows, name}
const layerControl = L.control.layers(baseLayers, { "GPS-Track": gpsLayer }, { position: "topleft" }).addTo(map);

/** Kartenebenen einer Spur, bei Bedarf angelegt. Ändert sich der Name (anderes
 *  Druckflächenmodell), wird nur der Eintrag im Ebenen-Menü erneuert. */
function layersOf(k) {
  let ly = modelLayers[k];
  if (!ly) ly = modelLayers[k] = { track: L.layerGroup().addTo(map), arrows: L.layerGroup().addTo(map), name: null };
  const name = series(k).short;
  if (ly.name !== name) {
    if (ly.name) { layerControl.removeLayer(ly.track); layerControl.removeLayer(ly.arrows); }
    layerControl.addOverlay(ly.track, `${name}: Modellspur`);
    layerControl.addOverlay(ly.arrows, `${name}: Windpfeile`);
    ly.name = name;
  }
  return ly;
}

// --- Zustand ----------------------------------------------------------------
const state = {
  track: null,      // {name, points:[{tMs,lat,lon,z}]}
  runs: {},         // key -> [{sec, endSec}] | {error}, passend zum Abschnitt
  archive: {},      // key -> {startSec, endSec} | {error}
  results: null,    // {i0, i1, models: {key: {...}}}
  running: null,    // AbortController
};
const selected = new Set(
  Array.isArray(saved.models) ? saved.models.filter((k) => MODELS[k]) : ["icon_d2", "icon_eu"],
);
if (typeof saved.showArrows === "boolean") el("showArrows").checked = saved.showArrows;
if (["csv", "geojson", "gpx", "kml"].includes(saved.downloadFmt)) el("downloadfmt").value = saved.downloadFmt;
const pickedRuns = new Set(); // Schlüssel wie runKey()
// Vergleich mit einem Druckflächenmodell (Open-Meteo: S3 oder öffentliche API).
// run = Laufbeginn (ms) für einen Einzellauf -- vorbereitet, für die
// Druckflächen in der Oberfläche noch nicht wählbar; null = Archiv aus den jüngsten Läufen.
const plState = {
  on: !!saved.pl?.on,
  model: PL_MODELS[saved.pl?.model] ? saved.pl.model : "icon_eu",
  run: null,
  avail: null,   // {ok, note} für den gewählten Abschnitt, null = ungeprüft
  probe: null,   // AbortController der laufenden Prüfung
};

// --- Formatierung -----------------------------------------------------------
const pad2 = (n) => String(n).padStart(2, "0");
const fmtT = (ms) => new Date(ms).toISOString().slice(11, 19);
const fmtHM = (ms) => new Date(ms).toISOString().slice(11, 16);
const fmtDay = (ms) => {
  const d = new Date(ms);
  return `${pad2(d.getUTCDate())}.${pad2(d.getUTCMonth() + 1)}. ${pad2(d.getUTCHours())} UTC`;
};
const fmtDate = (ms) => {
  const d = new Date(ms);
  return `${pad2(d.getUTCDate())}.${pad2(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
};
const toInput = (ms) => new Date(ms).toISOString().slice(0, 19);
const fromInput = (v) => Date.parse(v.length === 16 ? `${v}:00Z` : `${v}Z`);
// Anzeige in den gewählten Einheiten (gerechnet wird durchgehend in m, m/s).
const fmtDist = (m, d = 2) => `${distToDisplay(m).toFixed(d)} ${distUnit()}`;
const fmtSpd = (ms, sign = false) =>
  `${sign && ms >= 0 ? "+" : ""}${windToDisplay(ms).toFixed(1)} ${windUnit()}`;
// Höhenbezug der angezeigten Höhen: "qne" = Druckhöhe (Standardatmosphäre,
// z. B. ADS-B), "amsl" = über NN. Nach einer Rechnung der, mit dem gerechnet
// wurde, sonst der des Häkchens.
const altRef = () => state.results?.altRef ?? (el("qne").checked ? "qne" : "amsl");
const fmtZ = (m) => `${fmtHeight(m)} ${altRef() === "qne" ? "Druckhöhe" : "NN"}`;

function setStatus(msg, isError = false) {
  el("status").textContent = msg;
  el("status").className = isError ? "error" : "";
}

// --- Modellliste + Archiv ---------------------------------------------------
function renderModelList() {
  const box = el("modellist");
  box.innerHTML = "";
  for (const k of MODEL_ORDER) {
    const avail = availability(k);
    const row = document.createElement("label");
    row.className = `model-row${avail.ok ? "" : " off"}`;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = selected.has(k) && avail.ok;
    cb.disabled = !avail.ok;
    cb.addEventListener("change", () => {
      if (cb.checked) selected.add(k); else selected.delete(k);
      persist();
      updateRunButton();
    });
    const chip = document.createElement("span");
    chip.className = "chip dash";
    chip.style.setProperty("--c", MODEL_STYLE[k].color);
    const name = document.createElement("span");
    name.className = "model-name";
    name.textContent = SHORT[k];
    const note = document.createElement("span");
    note.className = "hint model-note mono";
    note.textContent = avail.note;
    row.append(cb, chip, name, note);
    box.append(row);
  }
  renderPlRow();
  syncGrametControls();
  updateRunButton();
}

// --- Vergleich auf Druckflächen ---------------------------------------------
{
  const sel = el("plmodel");
  for (const [k, m] of Object.entries(PL_MODELS)) sel.append(new Option(m.label, k));
  sel.value = plState.model;
  el("plon").checked = plState.on;
  el("plon").addEventListener("change", () => {
    plState.on = el("plon").checked;
    persist();
    if (plState.on && !plState.avail) probePl(); else renderPlRow();
  });
  sel.addEventListener("change", () => {
    plState.model = sel.value;
    persist();
    markStale();
    probePl();
  });
}

function plAvailability() {
  if (!segment()) return { ok: true, note: "" };
  return plState.avail || { ok: false, note: plState.probe ? "prüfe …" : "" };
}

function renderPlRow() {
  const a = plAvailability();
  el("plchip").className = chipClass("pl");
  el("plchip").style.setProperty("--c", PL_STYLE.color);
  el("plmodel").disabled = !plState.on;
  el("plnote").textContent = plState.on ? a.note : "";
  el("plrow").classList.toggle("off", plState.on && !a.ok && !plState.probe);
  updateRunButton();
}

/** Prüfen, ob das Druckflächenmodell den Abschnitt abdeckt (Ort + Zeit). */
async function probePl() {
  plState.probe?.abort();
  plState.avail = null;
  const seg = segment();
  if (!seg || !plState.on) { plState.probe = null; renderPlRow(); return; }
  const ctrl = new AbortController();
  plState.probe = ctrl;
  renderPlRow();
  const pts = state.track.points;
  try {
    plState.avail = await probePressureModel(plState.model, pts[seg.i0], pts[seg.i1],
      { run: plState.run, signal: ctrl.signal });
  } catch (err) {
    if (err.name === "AbortError") return;
    plState.avail = { ok: false, note: /Kontingent/.test(err.message) ? "Open-Meteo-Limit erreicht" : "Open-Meteo nicht erreichbar" };
  }
  if (plState.probe === ctrl) plState.probe = null;
  renderPlRow();
}

// --- Einzelne Modellläufe ---------------------------------------------------
// Je Modell die Läufe, die vor Fahrtbeginn gestartet sind und bis zum Ende
// reichen: Was hätte die Vorhersage 6, 12, 24 h vorher gesagt? Gesucht wird
// erst, wenn der Bereich aufgeklappt ist (modelruns.js fragt je Termin an).
let runsProbe = null;

async function loadRuns() {
  runsProbe?.abort();
  runsProbe = null;
  state.runs = {};
  const seg = segment();
  if (!seg || !el("runsbox").open) {
    if (!seg) pickedRuns.clear();
    renderRunList();
    return;
  }
  const ctrl = runsProbe = new AbortController();
  const t0 = state.track.points[seg.i0].tMs / 1000, t1 = state.track.points[seg.i1].tMs / 1000;
  renderRunList();
  await Promise.all(MODEL_ORDER.map(async (k) => {
    let res;
    try {
      res = (await listRuns(k, { beforeSec: t0, signal: ctrl.signal })).filter((x) => x.endSec >= t1);
    } catch (err) {
      if (err.name === "AbortError") return;
      res = { error: err.message };
    }
    if (runsProbe === ctrl) state.runs[k] = res;
  }));
  if (runsProbe !== ctrl) return;
  runsProbe = null;
  for (const k of [...pickedRuns]) if (!runOf(k)) pickedRuns.delete(k);
  renderRunList();
}

/** {model, run} zum Schlüssel, null wenn der Lauf (nicht mehr) passt. */
function runOf(k) {
  const p = parseRunKey(k), list = p && state.runs[p.model];
  const run = Array.isArray(list) ? list.find((x) => x.sec === p.runSec) : null;
  return run && inModelArea(p.model) ? { model: p.model, run } : null;
}

/** Gewählte, rechenbare Läufe in fester Reihenfolge: Modell, dann neuester zuerst. */
function readyRuns() {
  return MODEL_ORDER.flatMap((m) => (Array.isArray(state.runs[m]) ? state.runs[m] : [])
    .map((x) => runKey(m, x.sec)).filter((k) => pickedRuns.has(k) && runOf(k)));
}

function renderRunList() {
  const box = el("runlist");
  box.replaceChildren();
  const seg = segment(), n = pickedRuns.size;
  el("runscount").textContent = n ? `(${n} gewählt)` : "";
  const any = MODEL_ORDER.some((k) => state.runs[k]?.length);
  el("runsnote").textContent = !seg ? "Erst einen Track laden."
    : runsProbe ? "Suche Läufe auf dem Server …"
      : any ? "In Klammern: Vorlaufzeit bis Fahrtbeginn. Gezeigt werden nur Läufe, die die ganze Fahrt abdecken."
        : "Für diese Fahrt liegen keine Einzelläufe mehr auf dem Server.";
  if (seg && !runsProbe) {
    const t0 = state.track.points[seg.i0].tMs / 1000;
    for (const m of MODEL_ORDER) {
      const list = state.runs[m];
      if (!list || (!list.error && !list.length)) continue;
      const head = document.createElement("div");
      head.className = "run-model";
      const name = document.createElement("span");
      name.className = "model-name";
      name.textContent = SHORT[m];
      head.append(name);
      box.append(head);
      if (list.error || !inModelArea(m)) {
        const note = document.createElement("span");
        note.className = "hint";
        note.textContent = list.error ? "Läufe nicht abrufbar" : "außerhalb des Modellgebiets";
        head.append(note);
        continue;
      }
      const keys = list.map((x) => runKey(m, x.sec));
      const all = keys.every((k) => pickedRuns.has(k));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chipbtn";
      btn.textContent = all ? "keine" : "alle";
      btn.addEventListener("click", () => {
        for (const k of keys) if (all) pickedRuns.delete(k); else pickedRuns.add(k);
        renderRunList();
        markStale();
      });
      head.append(btn);
      for (const x of list) {
        const k = runKey(m, x.sec);
        const row = document.createElement("label");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = pickedRuns.has(k);
        cb.value = k;
        cb.addEventListener("change", () => {
          if (cb.checked) pickedRuns.add(k); else pickedRuns.delete(k);
          renderRunList();
          markStale();
          box.querySelector(`input[value="${k}"]`)?.focus(); // Liste wurde neu gebaut
        });
        row.append(cb, `${fmtRun(x.sec)} (${fmtLead(t0 - x.sec)})`);
        box.append(row);
      }
    }
  }
  updateRunButton();
}
const fmtLead = (sec) => `${(sec / 3600).toFixed(sec < 36000 ? 1 : 0).replace(".", ",")} h`;
el("runsbox").addEventListener("toggle", () => { if (el("runsbox").open) loadRuns(); });

/** Liegt der gewählte Abschnitt ganz im Modellgebiet? */
function inModelArea(k) {
  const seg = segment();
  return !seg || ptsInArea(k, state.track.points.slice(seg.i0, seg.i1 + 1));
}

function ptsInArea(k, pts) {
  const b = MODELS[k].bbox;
  return pts
    .every((p) => p.lat >= b.latMin && p.lat <= b.latMax && p.lon >= b.lonMin && p.lon <= b.lonMax);
}

/** Kann das Modell den gewählten Fahrtabschnitt rechnen? */
function availability(k) {
  const seg = segment();
  return coverage(k, seg ? state.track.points.slice(seg.i0, seg.i1 + 1) : null);
}

/** Deckt das Modell (Archiv + Gebiet) diese Punkte ab? pts = null: kein Track. */
function coverage(k, pts) {
  const a = state.archive[k];
  if (!a) return { ok: false, note: "prüfe Archiv …" };
  if (a.error) return { ok: false, note: "Server nicht erreichbar" };
  const archiveNote = `Archiv ab ${fmtDay(a.startSec * 1000)}`;
  if (!pts) return { ok: true, note: archiveNote };
  if (!ptsInArea(k, pts)) {
    return { ok: false, note: "außerhalb des Modellgebiets" };
  }
  const t0 = pts[0].tMs / 1000, t1 = pts.at(-1).tMs / 1000;
  if (t0 < a.startSec) return { ok: false, note: `nicht mehr im Archiv (ab ${fmtDay(a.startSec * 1000)})` };
  if (t1 > a.endSec) return { ok: false, note: "noch keine Daten" };
  return { ok: true, note: archiveNote };
}

async function loadArchives() {
  await Promise.all(MODEL_ORDER.map(async (k) => {
    try {
      const c = bboxCenter(k);
      state.archive[k] = await probeArchive(k, c.lat, c.lon);
    } catch (err) {
      state.archive[k] = { error: err.message };
    }
  }));
  const ok = MODEL_ORDER.filter((k) => !state.archive[k].error);
  el("archivehint").textContent = ok.length
    ? `Rückblick möglich bis ${fmtDay(Math.min(...ok.map((k) => state.archive[k].startSec)) * 1000)} ` +
      "(Archiv des Servers, live abgefragt)"
    : "Datenarchiv nicht erreichbar – bitte später erneut versuchen.";
  el("archivehint").classList.toggle("error", !ok.length);
  renderModelList();
}

// --- Track laden ------------------------------------------------------------
async function loadFile(file) {
  if (!file) return;
  const text = await file.text();
  // Ein früher exportiertes Ergebnis (GeoJSON) statt eines GPX-Tracks?
  if (/\.(geo)?json$/i.test(file.name) || /^\s*\{/.test(text)) {
    loadResultFile(file.name, text);
    return;
  }
  try {
    const tr = parseTrackGPX(text);
    state.track = tr;
    state.results = null;
    clearResults();
    const [i0, i1] = detectFlight(tr.points);
    el("tstart").value = toInput(tr.points[i0].tMs);
    el("tend").value = toInput(tr.points[i1].tMs);
    for (const id of ["tstart", "tend"]) {
      el(id).disabled = false;
      el(id).min = toInput(tr.points[0].tMs);
      el(id).max = toInput(tr.points.at(-1).tMs);
    }
    setAltRef(looksLikePressureAltitude(tr.points.slice(i0, i1 + 1)) ? "qne" : "amsl", true);
    const p0 = tr.points[0];
    const skipped = tr.skipped.noTime + tr.skipped.noEle;
    el("trackinfo").textContent =
      `${file.name} · ${fmtDate(p0.tMs)} · ${tr.points.length} Punkte` +
      (skipped ? ` (${skipped} ohne Zeit/Höhe übersprungen)` : "");
    drawGps();
    updateLegend();
    updateFlightHint();
    renderModelList();
    probePl();
    loadRuns();
    setStatus("Track geladen. Fahrtabschnitt prüfen und berechnen.");
  } catch (err) {
    setStatus(`GPX nicht lesbar: ${err.message}`, true);
  }
}

/** Darstellung einer Spur aus einer Ergebnisdatei: bekannte Spuren wie
 *  gerechnet (Farbe, Muster, Kürzel), unbekannte so, wie die Datei sie nennt. */
function defFromFile(s) {
  if (MODEL_STYLE[s.key]) return baseSeries(s.key);
  const run = parseRunKey(s.key);
  if (run) return { ...runDef(run), color: s.color };
  const pl = /^pl_(.+)$/.exec(s.key || "");
  if (pl && PL_MODELS[pl[1]]) return plDef(pl[1]);
  return {
    short: s.label, tiny: s.label.slice(0, 6), color: s.color, dash: s.dash,
    dot: !!pl, legend: s.source || s.label, csv: s.key || "spur",
  };
}

/** Exportiertes Hindcast-Ergebnis (GeoJSON) laden und ohne neue Rechnung
 *  genauso anzeigen wie nach „Diagnose berechnen“. Kennzahlen, Diagramme
 *  usw. entstehen wie sonst aus den Punkten (drawResults). Der Track ist dann
 *  nur der ausgewertete Abschnitt; neu rechnen geht, solange das Archiv reicht. */
function loadResultFile(name, text) {
  let data;
  try {
    const obj = JSON.parse(text);
    if (!isHindcastGeoJSON(obj)) {
      throw new Error("kein Hindcast-Export. Geladen werden können GPX-Tracks und hier heruntergeladene GeoJSON-Ergebnisse");
    }
    data = parseHindcastGeoJSON(obj);
  } catch (err) {
    setStatus(`Datei nicht lesbar: ${err.message}`, true);
    return;
  }
  if (state.running) state.running.abort();
  const { gps } = data;
  // Schlüssel je Spur: Modelllevel-Modelle unter ihrem Namen, Druckflächen als "pl".
  const models = {}, defs = {}, order = [];
  for (const sr of data.series) {
    let k = MODEL_STYLE[sr.key] ? sr.key : /^pl_/.test(sr.key || "") ? "pl" : `file_${order.length}`;
    if (models[k]) k = `file_${order.length}`;
    order.push(k);
    defs[k] = defFromFile(sr);
    models[k] = { points: sr.points, wind: sr.wind, status: sr.status, reason: sr.reason, belowShare: sr.belowShare };
  }
  state.track = { name: data.trackName, points: gps, skipped: { noTime: 0, noEle: 0 }, fromFile: true };
  setAltRef(data.altRef, false);
  state.results = null;
  clearResults();
  el("tstart").value = toInput(gps[0].tMs);
  el("tend").value = toInput(Math.ceil(gps.at(-1).tMs / 1000) * 1000);
  for (const id of ["tstart", "tend"]) {
    el(id).disabled = false;
    el(id).min = toInput(gps[0].tMs);
    el(id).max = toInput(Math.ceil(gps.at(-1).tMs / 1000) * 1000);
  }
  el("trackinfo").textContent =
    `${name} · Ergebnisdatei · ${fmtDate(gps[0].tMs)} · ${gps.length} Punkte`;
  state.results = {
    i0: 0, i1: gps.length - 1, gps, models, order, defs, computedAt: data.computedAt, altRef: data.altRef, fromFile: true,
  };
  drawResults();
  updateFlightHint();
  renderModelList();
  probePl();
  loadRuns();
  const when = data.computedAt ? ` (Rechnung vom ${fmtDate(data.computedAt)}, ${fmtHM(data.computedAt)} UTC)` : "";
  setStatus(`Ergebnis aus Datei geladen${when}, ohne neue Rechnung. ` +
    "„Diagnose berechnen“ rechnet neu, soweit das Serverarchiv die Tage noch hat.");
}

el("gpxfile").addEventListener("change", (e) => loadFile(e.target.files[0]));
// Datei auch per Ziehen auf das Feld oder die Karte annehmen.
for (const target of [el("dropzone"), el("map")]) {
  target.addEventListener("dragover", (e) => { e.preventDefault(); el("dropzone").classList.add("over"); });
  target.addEventListener("dragleave", () => el("dropzone").classList.remove("over"));
  target.addEventListener("drop", (e) => {
    e.preventDefault();
    el("dropzone").classList.remove("over");
    loadFile(e.dataTransfer.files[0]);
  });
}

/** Höhenbezug setzen (beim Laden): auto = aus den Daten erkannt. */
function setAltRef(ref, auto) {
  el("qne").checked = ref === "qne";
  el("qnehint").textContent = ref !== "qne" ? ""
    : auto ? "Erkannt: Höhen in 25-ft-Stufen (ADS-B/Transponder). Gerechnet wird auf der Druckfläche, " +
      "die zur Druckhöhe gehört, nicht in dieser Höhe über NN."
      : "Laut Ergebnisdatei mit Druckhöhe gerechnet.";
}

el("qne").addEventListener("change", () => {
  el("qnehint").textContent = el("qne").checked
    ? "Gerechnet wird auf der Druckfläche, die zur Druckhöhe gehört (Standardatmosphäre, 1013,25 hPa)." : "";
  if (state.results) markStale();
  else if (state.track) { updateFlightHint(); drawGps(false); }
});

/** Gewählter Fahrtabschnitt als Indizes in den Track. */
function segment() {
  if (!state.track) return null;
  const pts = state.track.points;
  const tA = fromInput(el("tstart").value), tB = fromInput(el("tend").value);
  if (!Number.isFinite(tA) || !Number.isFinite(tB)) return null;
  const i0 = pts.findIndex((p) => p.tMs >= tA);
  let i1 = pts.length - 1;
  while (i1 > 0 && pts[i1].tMs > tB) i1--;
  if (i0 < 0 || i1 <= i0) return null;
  return { i0, i1 };
}

function updateFlightHint() {
  const seg = segment();
  if (!seg) { el("flighthint").textContent = state.track ? "Beginn/Ende ungültig." : ""; return; }
  const pts = state.track.points;
  const a = pts[seg.i0], b = pts[seg.i1];
  const zMax = Math.max(...pts.slice(seg.i0, seg.i1 + 1).map((p) => p.z));
  el("flighthint").textContent =
    `${Math.round((b.tMs - a.tMs) / 60000)} min · ${seg.i1 - seg.i0 + 1} Punkte · ` +
    `max. ${fmtZ(zMax)} · ${state.track.fromFile ? "Abschnitt aus der Ergebnisdatei" : "vorbelegt: Start bis Landung"}`;
}

for (const id of ["tstart", "tend"]) {
  el(id).addEventListener("change", () => {
    updateFlightHint();
    renderModelList();
    probePl();
    loadRuns();
    drawGps();
    markStale();
  });
}

/** Eingaben geändert, das angezeigte Ergebnis passt nicht mehr dazu. */
function markStale() {
  if (!state.results) return;
  el("run").textContent = "Diagnose neu berechnen";
  el("run").classList.add("stale");
  grametStale = true;
  grametMod?.setStale(true);
}

// --- GPS-Track zeichnen -----------------------------------------------------
function drawGps(fit = !state.results) {
  gpsLayer.clearLayers();
  const pts = state.track.points;
  const all = pts.map((p) => [p.lat, p.lon]);
  const seg = segment();
  // Ganzer Track blass (Vorbereitung/Bergung), gewählter Abschnitt kräftig.
  L.polyline(all, { color: GPS_COLOR, weight: 2, opacity: 0.35 }).addTo(gpsLayer);
  if (seg) {
    const part = all.slice(seg.i0, seg.i1 + 1);
    L.polyline(part, { color: "#fff", weight: 7, opacity: 0.8 }).addTo(gpsLayer);
    L.polyline(part, { color: GPS_COLOR, weight: 4 }).addTo(gpsLayer)
      .bindTooltip("GPS-Track (gefahren)", { sticky: true });
    L.circleMarker(part[0], { radius: 6, color: "#fff", weight: 2, fillColor: GPS_COLOR, fillOpacity: 1 })
      .addTo(gpsLayer).bindTooltip(`Start ${fmtT(pts[seg.i0].tMs)} UTC`);
    L.circleMarker(part.at(-1), { radius: 6, color: "#fff", weight: 2, fillColor: GPS_COLOR, fillOpacity: 1 })
      .addTo(gpsLayer).bindTooltip(`GPS-Ende ${fmtT(pts[seg.i1].tMs)} UTC`);
    addTimeMarks(pts.slice(seg.i0, seg.i1 + 1), GPS_COLOR, gpsLayer);
  }
  if (fit) fitVisible(L.latLngBounds(all).pad(0.1));
}

// Kartenlegende statt Endbeschriftungen an den Spuren -- die Modellspuren
// enden oft dicht beieinander, Beschriftungen überlappten dort.
const legend = L.control({ position: "bottomleft" });
legend.onAdd = () => L.DomUtil.create("div", "diag-legend");
legend.addTo(map);
function updateLegend(keys = []) {
  const line = (color, dash, w = 3) =>
    `<svg width="26" height="8" aria-hidden="true"><line x1="1" y1="4" x2="25" y2="4" stroke="${color}" ` +
    `stroke-width="${w}"${dash ? ` stroke-dasharray="${dash.split(" ").map((x) => x / 2).join(" ")}"` : ""}/></svg>`;
  const c = legend.getContainer();
  c.hidden = !state.track;
  c.innerHTML = [`${line(GPS_COLOR, null, 4)} GPS-Track (gefahren)`,
    ...keys.map((k) => `${line(series(k).color, series(k).dash)} ${series(k).legend}`)]
    .map((x) => `<div>${x}</div>`).join("");
}

/** Auf den Teil der Karte einpassen, den das Bedienfeld nicht verdeckt
 *  (rechts am Desktop, unten als Bottom-Sheet am Handy) und auch nicht das
 *  angedockte GRAMET. */
function fitVisible(bounds) {
  const mapR = el("map").getBoundingClientRect(), pr = el("panel").getBoundingClientRect();
  const bottomSheet = pr.width > mapR.width * 0.8;
  map.fitBounds(bounds, {
    paddingTopLeft: [20, 20],
    paddingBottomRight: bottomSheet ? [20, pr.height + 20] : [pr.width + 30, 20 + grametDockHeight()],
  });
}

/** 10-Minuten-Marken (volle 10 min UTC) entlang einer Punktfolge. */
function addTimeMarks(pts, color, layer) {
  const step = 600e3;
  let j = 0;
  for (let t = Math.ceil(pts[0].tMs / step) * step; t <= pts.at(-1).tMs; t += step) {
    while (j < pts.length - 1 && pts[j + 1].tMs <= t) j++;
    const p = pts[j];
    L.circleMarker([p.lat, p.lon], { radius: 4, color, weight: 2, fillColor: "#fff", fillOpacity: 1 })
      .bindTooltip(`${fmtHM(t)} UTC · ${fmtZ(p.z)}`).addTo(layer);
  }
}

// --- Berechnung -------------------------------------------------------------
function updateRunButton() {
  if (state.running) return;
  const seg = segment();
  const any = MODEL_ORDER.some((k) => selected.has(k) && availability(k).ok) || plReady() || readyRuns().length > 0;
  el("run").disabled = !(seg && any);
}

const plReady = () => plState.on && !!plState.avail?.ok;

function setProgress(frac) {
  el("progress").hidden = frac == null;
  el("progress").classList.toggle("indeterminate", frac === 0);
  el("progressbar").style.width = `${Math.round((frac || 0) * 100)}%`;
}

el("run").addEventListener("click", () => {
  if (state.running) { state.running.abort(); return; }
  run();
});

async function run() {
  const seg = segment();
  if (!seg) return;
  const models = MODEL_ORDER.filter((k) => selected.has(k) && availability(k).ok);
  if (plReady()) models.push("pl");
  const runs = readyRuns();
  models.push(...runs);
  // Darstellung so festhalten, wie gerechnet wurde (Modellwahl kann sich danach ändern).
  const defs = Object.fromEntries(models.map((k) => [k, baseSeries(k)]));
  for (const m of MODEL_ORDER) {
    const own = runs.filter((k) => defs[k].model === m);
    own.forEach((k, i) => { defs[k] = runDef(defs[k], i, own.length); });
  }
  // Nachschlagen vor dem Rechnen: die Liste kann sich währenddessen ändern.
  const runInfo = Object.fromEntries(runs.map((k) => [k, runOf(k)]));
  const gps = state.track.points.slice(seg.i0, seg.i1 + 1);
  const qne = el("qne").checked;
  const ctrl = new AbortController();
  state.running = ctrl;
  el("run").textContent = "Abbrechen";
  el("run").classList.remove("stale");
  el("run").classList.add("running");
  setProgress(0);
  setStatus(`Lade Modellwind und rechne (${models.length > 4 ? `${models.length} Spuren` : models.map((k) => defs[k].short).join(", ")}) …`);

  const frac = Object.fromEntries(models.map((k) => [k, 0]));
  const showFrac = () => setProgress(Math.max(0.02, models.reduce((s, k) => s + frac[k], 0) / models.length));
  const out = {};
  try {
    // Höchstens vier Spuren gleichzeitig: mit vielen Läufen sonst zu viele
    // parallele Abrufe auf dem Server.
    const queue = [...models];
    const worker = async () => {
      for (let k = queue.shift(); k && !ctrl.signal.aborted; k = queue.shift()) {
        const key = k, prog = (f) => { frac[key] = f; showFrac(); };
        out[key] = key === "pl"
          ? await runPressure(plState.model, plState.run, gps, qne, ctrl.signal, prog)
          : await runModel(runInfo[key]?.model ?? key, gps, qne, ctrl.signal, prog, runInfo[key]?.run);
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    if (ctrl.signal.aborted) throw Object.assign(new Error("Abgebrochen"), { name: "AbortError" });
    state.results = {
      i0: seg.i0, i1: seg.i1, gps, models: out, order: models, defs, computedAt: Date.now(), altRef: qne ? "qne" : "amsl",
    };
    drawResults();
    const notes = models.flatMap((k) => {
      const r = out[k], n = [], name = defs[k].short;
      if (r.status !== "ok") n.push(`${name}: Abbruch um ${fmtT(r.points.at(-1).tMs)} UTC – ${r.reason}`);
      if (r.belowShare > 0.02) {
        n.push(`${name}: ${Math.round(r.belowShare * 100)} % der Schritte unter ` +
          (k === "pl" ? "Gelände (10-m-Wind verwendet)" : "Modellgelände (unterstes Level verwendet)"));
      }
      return n;
    });
    setStatus(`Fertig.${notes.length ? `\n${notes.join("\n")}` : ""}`);
  } catch (err) {
    ctrl.abort(); // scheitert eine Spur, die übrigen nicht weiterladen lassen
    if (err.name === "AbortError") setStatus("Abgebrochen.");
    else { console.error(err); setStatus(err.message, true); }
  } finally {
    state.running = null;
    el("run").classList.remove("running");
    el("run").textContent = "Diagnose berechnen";
    setProgress(null);
    updateRunButton();
  }
}

/** Modellspur + Modellwind am GPS-Ort für ein Modell. qne: Höhen sind
 *  Druckhöhen -> Wind auf der zugehörigen Druckfläche (Modelldruck p der
 *  Level, in ln p interpoliert) statt in fester Höhe über NN.
 *  run: einzelner Modelllauf {sec, endSec}, sonst die jüngsten Läufe. */
async function runModel(k, gps, qne, signal, onProgress, run = null) {
  const wf = new WindField(k, { signal, run });
  const zMax = Math.max(...gps.map((p) => p.z));
  await wf.init(gps[0].lat, gps[0].lon, zMax, gps[0].tMs, gps.at(-1).tMs, qne ? ["height", "pressure"] : "height");
  const count = { n: 0, below: 0 };
  const windAt = async (lat, lon, z, tMs) => {
    count.n++;
    const r = qne
      ? await wf.windAt(lat, lon, { type: "pressure", value: pressureAtPressureAltitude(z) }, tMs)
      : await wf.windAt(lat, lon, { type: "height", mode: "amsl", value: z }, tMs);
    if (r.error && (qne ? PRESSURE_BELOW_GROUND : BELOW_GROUND).test(r.error)) {
      count.below++;
      return wf.windAt(lat, lon, { type: "height", mode: "agl", value: 0 }, tMs);
    }
    return r;
  };
  return alongTrack(windAt, count, gps, signal, onProgress);
}

/** Dasselbe auf Druckflächen + 10 m (Open-Meteo: S3 oder öffentliche API). Erst den
 *  Korridor entlang des GPS-Tracks in wenigen Anfragen laden (30 % des
 *  Fortschritts), dann rechnen; was die Modellspur außerhalb braucht, lädt
 *  PressureField nach. */
async function runPressure(model, run, gps, qne, signal, onProgress) {
  const pf = new PressureField(model, {
    run, signal,
    onWait: (sec) => setStatus(`Open-Meteo-Minutenlimit erreicht – warte ${sec} s und rechne dann weiter …`),
  });
  pf.init(Math.max(...gps.map((p) => p.z)), gps[0].tMs, gps.at(-1).tMs);
  await pf.prefetch(gps, (f) => onProgress(0.3 * f));
  const count = { n: 0, below: 0 };
  const windAt = async (lat, lon, z, tMs) => {
    count.n++;
    const r = await pf.windAt(lat, lon, z, tMs, qne ? pressureAtPressureAltitude(z) : null);
    if (r.below) count.below++;
    return r;
  };
  return alongTrack(windAt, count, gps, signal, (f) => onProgress(0.3 + 0.7 * f));
}

/** Modellspur entlang des GPS-Profils + Modellwind an den GPS-Orten,
 *  unabhängig von der Datenquelle (windAt). */
async function alongTrack(windAt, count, gps, signal, onProgress) {
  // Modellspur: 90 % des Fortschritts, Wind am GPS-Ort den Rest.
  const res = await computeAlongProfile({
    windAt, lat0: gps[0].lat, lon0: gps[0].lon, profile: gps, signal,
    onProgress: (f) => onProgress(0.9 * f),
  });
  const belowShare = count.n ? count.below / count.n : 0;
  // Modellwind am tatsächlichen Ballonort -- für Geschwindigkeits-/
  // Richtungsvergleich und Windpfeile (unabhängig von der Spurabweichung).
  const wind = [];
  for (let i = 0; i < gps.length; i++) {
    if (signal.aborted) throw Object.assign(new Error("Abgebrochen"), { name: "AbortError" });
    const p = gps[i];
    const w = await windAt(p.lat, p.lon, p.z, p.tMs);
    wind.push(w.error ? null : speedDir(w.u, w.v));
    if (i % 50 === 0) onProgress(0.9 + 0.1 * (i / gps.length));
  }
  onProgress(1);
  return { ...res, belowShare, wind };
}

// --- Ergebnisse -------------------------------------------------------------
const charts = {};
let leadChart = null; // Ablage über Vorlaufzeit, ohne Zeitachse -> nicht in charts
let cursor = null; // {gps, models:{k: marker}, lines:{k: polyline}}

function clearResults() {
  for (const [k, ly] of Object.entries(modelLayers)) {
    ly.track.clearLayers(); ly.arrows.clearLayers();
    // Einzelläufe wechseln von Rechnung zu Rechnung -- nicht im Ebenen-Menü sammeln.
    if (parseRunKey(k) || k.startsWith("file_")) {
      for (const x of [ly.track, ly.arrows]) { layerControl.removeLayer(x); map.removeLayer(x); }
      delete modelLayers[k];
    }
  }
  leadChart?.destroy();
  leadChart = null;
  cursorLayer.clearLayers();
  cursor = null;
  for (const id of Object.keys(charts)) { charts[id].destroy(); delete charts[id]; }
  el("results").hidden = true;
  if (!state.results) hideGramet(); // anderer Track geladen
  el("run").classList.remove("stale");
  el("run").textContent = "Diagnose berechnen";
}

const resultKeys = () => (state.results?.order || []).filter((k) => state.results.models[k]);

function drawResults() {
  const { gps, models } = state.results;
  clearResults();
  drawGps();
  const keys = resultKeys();
  // Einheitenunabhängig, daher einmal je Rechnung.
  const obs = gps.map((_, i) => obsVel(gps, i));
  state.results.obs = obs;
  state.results.stats = Object.fromEntries(keys.map((k) => [k, diagStats(gps, models[k].points, obs, models[k].wind)]));

  drawModelTracks(keys);
  drawArrows();
  updateLegend(keys);
  fitResults();

  renderStats(keys);
  drawCharts(keys);

  // Zeitschieber + Cursor-Marker (nicht anklickbar: sie sollen weder
  // Tooltips aufspannen noch den Maussync über der Spur stören).
  cursor = { gps: null, models: {}, lines: {} };
  for (const k of keys) {
    cursor.lines[k] = L.polyline([], { color: series(k).color, weight: 1.5, dashArray: "2 4", interactive: false })
      .addTo(cursorLayer);
    cursor.models[k] = L.circleMarker([0, 0], {
      radius: 7, color: "#fff", weight: 2, fillColor: series(k).color, fillOpacity: 1, interactive: false,
    }).addTo(cursorLayer);
  }
  cursor.gps = L.circleMarker([0, 0], {
    radius: 8, color: "#fff", weight: 2, fillColor: GPS_COLOR, fillOpacity: 1, interactive: false,
  }).addTo(cursorLayer);
  el("tslider").max = String(gps.length - 1);
  el("tslider").value = "0";
  el("results").hidden = false;
  updateCursor();
  grametStale = false;
  grametMod?.setStale(false);
  syncGrametControls();
  refreshGramet();
}

/** GPS-Track und alle Modellspuren einpassen. */
function fitResults() {
  const { gps, models } = state.results;
  const bounds = L.latLngBounds(gps.map((p) => [p.lat, p.lon]));
  for (const k of resultKeys()) models[k].points.forEach((p) => bounds.extend([p.lat, p.lon]));
  fitVisible(bounds.pad(0.05));
}

function drawModelTracks(keys) {
  const { models } = state.results;
  for (const ly of Object.values(modelLayers)) ly.track.clearLayers();
  for (const k of keys) {
    const r = models[k], st = series(k);
    const ll = r.points.map((p) => [p.lat, p.lon]);
    L.polyline(ll, { color: "#fff", weight: 6, opacity: 0.75 }).addTo(layersOf(k).track);
    L.polyline(ll, { color: st.color, weight: 3.5, dashArray: st.dash }).addTo(layersOf(k).track)
      .bindTooltip(`Modellspur ${series(k).short}`, { sticky: true });
    L.circleMarker(ll.at(-1), { radius: 6, color: "#fff", weight: 2, fillColor: st.color, fillOpacity: 1 })
      .addTo(layersOf(k).track)
      .bindTooltip(`${series(k).short}: Ende ${fmtT(r.points.at(-1).tMs)} UTC`);
    addTimeMarks(r.points, st.color, layersOf(k).track);
  }
}

/** Kennzahlen-Tabelle: Zeilen = Kennzahl, Spalten = Modell. */
function renderStats(keys) {
  const { gps, models, stats } = state.results;
  const head = `<tr><th></th>${keys.map((k) =>
    `<th title="${series(k).short}"><span class="${chipClass(k)}" style="--c:${series(k).color}"></span>${series(k).tiny}</th>`).join("")}</tr>`;
  const s0 = stats[keys[0]];
  const rows = [
    ["Zeitraum", () => `${fmtHM(gps[0].tMs)}–${fmtHM(gps.at(-1).tMs)} UTC (${Math.round(s0.durSec / 60)} min)`, true],
    ...(keys.some((k) => series(k).runSec != null) ? [["Vorlaufzeit bei Beginn", (s, k) => (series(k).runSec == null
      ? "–" : fmtLead(gps[0].tMs / 1000 - series(k).runSec))]] : []),
    ["Start → Ende GPS", () => `${fmtDist(s0.directO, 1)} / ${Math.round(s0.brgO)}°`, true],
    ["Start → Ende Modell", (s) => `${fmtDist(s.directD, 1)} / ${Math.round(s.brgD)}°`],
    ["Ablage am Ende", (s) => fmtDist(s.endSep)],
    ["Ablage rel. zur Distanz", (s) => (s.relEnd == null ? "–" : `${Math.round(100 * s.relEnd)} %`)],
    ["Max. Ablage", (s) => fmtDist(s.maxSep)],
    ["Mittlere Ablage", (s) => fmtDist(s.meanSep)],
    ["Verlagerung GPS", () => fmtSpd(s0.vObs), true],
    ["Verlagerung Modell", (s) => fmtSpd(s.vMod)],
    ["Windfehler (Vektor, RMS)", (s) => (s.rmseVec == null ? "–" : fmtSpd(s.rmseVec))],
    ["Bias Geschw. (Modell − GPS)", (s) => (s.biasSpd == null ? "–" : fmtSpd(s.biasSpd, true))],
    ["Mittl. Richtungsfehler |Δ|", (s) => (s.meanAbsDir == null ? "–" : `${Math.round(s.meanAbsDir)}°`)],
    ["Unter Modellgelände", (s, k) => `${Math.round(100 * models[k].belowShare)} %`],
  ];
  const body = rows.map(([label, f, span]) => span
    ? `<tr><td>${label}</td><td colspan="${keys.length}">${f(s0)}</td></tr>`
    : `<tr><td>${label}</td>${keys.map((k) => `<td>${f(stats[k], k)}</td>`).join("")}</tr>`).join("");
  const partial = keys.filter((k) => models[k].status !== "ok");
  el("stats").innerHTML = head + body + (partial.length
    ? `<tr class="warn"><td colspan="${keys.length + 1}">Unvollständig: ${partial.map((k) => series(k).short).join(", ")} – Kennzahlen nur bis zum Abbruch.</td></tr>`
    : "");
}

function drawArrows() {
  const { gps, models } = state.results;
  for (const ly of Object.values(modelLayers)) ly.arrows.clearLayers();
  if (!el("showArrows").checked) return;
  // Viele Läufe ergäben am selben GPS-Ort ein Pfeilgestrüpp: ab fünf Spuren
  // nur noch die der Modelle ohne Einzelläufe.
  const all = resultKeys();
  for (const k of all.length > 4 ? all.filter((x) => series(x).runSec == null) : all) {
    const color = series(k).color, layer = layersOf(k).arrows;
    let last = -Infinity;
    gps.forEach((p, i) => {
      if (p.tMs - last < 120e3) return;
      last = p.tMs;
      const w = models[k].wind[i];
      if (!w) return;
      // Pfeil = Verlagerung in 2 min mit dem Modellwind
      const len = w.spd * 120;
      const [la2, lo2] = offset(p.lat, p.lon, w.dir, len);
      L.polyline([[p.lat, p.lon], [la2, lo2]], { color, weight: 2 }).addTo(layer)
        .bindTooltip(`${fmtT(p.tMs)} UTC, ${fmtZ(p.z)}<br>${series(k).short}: ${fmtSpd(w.spd)} nach ${Math.round(w.dir)}°`);
      const hl = Math.max(40, len * 0.18);
      for (const b of [w.dir + 155, w.dir - 155]) {
        L.polyline([[la2, lo2], offset(la2, lo2, b, hl)], { color, weight: 2 }).addTo(layer);
      }
    });
  }
}
el("showArrows").addEventListener("change", () => { persist(); if (state.results) drawArrows(); });

function offset(lat, lon, brgDeg, meters) {
  const dLat = (meters * Math.cos(brgDeg * D2R)) / R / D2R;
  const dLon = (meters * Math.sin(brgDeg * D2R)) / (R * Math.cos(lat * D2R)) / D2R;
  return [lat + dLat, lon + dLon];
}

// Diagramm-Stützstelle j -> GPS-Index (Diagramme sind ausgedünnt).
let chartIdx = [];
let chartStep = 1;
const chartJ = (i) => Math.min(chartIdx.length - 1, Math.round(i / chartStep));

function drawCharts(keys) {
  const { gps, models, obs } = state.results;
  drawLead(keys);
  // Höchstens ~300 Stützstellen je Diagramm -- mehr sieht man nicht.
  const step = Math.max(1, Math.ceil(gps.length / 300));
  const idx = [];
  for (let i = 0; i < gps.length; i += step) idx.push(i);
  if (idx.at(-1) !== gps.length - 1) idx.push(gps.length - 1);
  chartIdx = idx;
  chartStep = step;
  const labels = idx.map((i) => fmtHM(gps[i].tMs));
  const sepOf = (k, i) => {
    const d = models[k].points[i];
    return d ? +distToDisplay(dist(gps[i].lat, gps[i].lon, d.lat, d.lon)).toFixed(3) : null;
  };
  const spdOf = (w) => (w ? +windToDisplay(w.spd).toFixed(2) : null);
  const ds = (label, data, color, extra = {}) => ({
    label, data, borderColor: color, backgroundColor: color, pointBackgroundColor: color,
    borderWidth: 2, pointRadius: 0, spanGaps: false, ...extra,
  });
  const dashOf = (k) => series(k).dash.split(" ").map(Number);
  const scatter = { borderWidth: 0, pointRadius: 2, showLine: false };

  mk("chSep", labels, keys.map((k) => ds(series(k).short, idx.map((i) => sepOf(k, i)), series(k).color, { borderDash: dashOf(k) })),
    distUnit(), { beginAtZero: true });
  mk("chSpd", labels, [
    ds("GPS über Grund", idx.map((i) => spdOf(obs[i])), GPS_COLOR),
    ...keys.map((k) => ds(series(k).short, idx.map((i) => spdOf(models[k].wind[i])),
      series(k).color, { borderDash: dashOf(k) })),
  ], windUnit(), { beginAtZero: true });
  // Richtung als Abweichung Modell − GPS (−180…180°): kein Sprung über Nord,
  // und echte Modellfehler stehen direkt als Abstand zur Nulllinie da.
  // Achse um 0 gespreizt (AsinhScale), damit die häufigen kleinen
  // Abweichungen nicht in der Mitte zusammenfallen.
  const faint = idx.map((i) => obs[i] && obs[i].spd < DIR_SURE_SPD);
  mk("chDir", labels, keys.map((k) => {
    const c = series(k).color, pc = faint.map((f) => (f ? fade(c, FAINT) : c));
    return ds(series(k).short, idx.map((i) => {
      const o = obs[i], w = models[k].wind[i];
      return o && w && o.spd > DIR_MIN_SPD ? Math.round(angleDiff(w.dir, o.dir)) : null;
    }), c, { ...scatter, pointBackgroundColor: pc, pointBorderColor: pc, pointBorderWidth: 0 });
  }), "Δ Richtung (°)", {
    type: "asinh", min: -180, max: 180,
    tickValues: [-180, -90, -30, -10, 0, 10, 30, 90, 180],
    ticks: { autoSkip: false, color: "#52514e", callback: (v) => (v > 0 ? `+${v}` : `${v}`) },
    grid: { color: (c) => (c.tick.value === 0 ? "#8a8984" : "#eeede9") },
  }, [dirBandPlugin], (it) => `${it.dataset.label}: ${it.raw > 0 ? "+" : ""}${it.raw}°` +
    (faint[it.dataIndex] ? " (GPS langsam)" : ""));
}

/** Ablage der Einzelläufe über ihrer Vorlaufzeit, je Modell eine Linie für
 *  die Ablage am Ende und (gestrichelt) die mittlere. Ab zwei Läufen. */
function drawLead(keys) {
  leadChart?.destroy();
  leadChart = null;
  const { gps, models, stats } = state.results;
  const lead = leadSeries(keys.map((k) => ({
    model: series(k).model, runSec: series(k).runSec, status: models[k].status, stats: stats[k],
  })), gps[0].tMs);
  const show = [...lead.values()].some((p) => p.length > 1);
  el("leadbox").hidden = !show;
  if (!show) return;
  const line = (label, color, pts, key, dash) => ({
    label, borderColor: color, backgroundColor: color, borderWidth: 2, borderDash: dash, pointRadius: 3.5,
    data: pts.map((p) => ({ x: +p.leadH.toFixed(2), y: +distToDisplay(p[key]).toFixed(3) })),
  });
  leadChart = new Chart(el("chLead"), {
    type: "line",
    data: {
      datasets: [...lead].flatMap(([m, pts]) => [
        line(`${TINY[m]} Ende`, MODEL_STYLE[m].color, pts, "end", []),
        line(`${TINY[m]} Mittel`, MODEL_STYLE[m].color, pts, "mean", [5, 4]),
      ]),
    },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false, interaction: { mode: "nearest", intersect: false },
      plugins: {
        legend: { labels: { color: "#3a3935", boxWidth: 14, boxHeight: 2, font: { size: 11 } } },
        tooltip: {
          callbacks: {
            title: (it) => `Lauf ${fmtRun(Math.round(gps[0].tMs / 1000 / 3600 - it[0].parsed.x) * 3600)}`,
            label: (it) => `${it.dataset.label}: ${it.parsed.y.toFixed(2)} ${distUnit()}`,
          },
        },
      },
      scales: {
        x: {
          type: "linear", min: 0, title: { display: true, text: "Vorlaufzeit bei Fahrtbeginn (h)", color: "#52514e" },
          ticks: { color: "#52514e" }, grid: { color: "#eeede9" },
        },
        y: {
          beginAtZero: true, title: { display: true, text: distUnit(), color: "#52514e" },
          ticks: { color: "#52514e" }, grid: { color: "#eeede9" },
        },
      },
    },
  });
}

// Graues Band ±30° im Richtungsdiagramm: „passt im Rahmen“.
const dirBandPlugin = {
  id: "diagDirBand",
  beforeDatasetsDraw(chart) {
    const y = chart.scales.y, { left, right } = chart.chartArea;
    const ctx = chart.ctx;
    ctx.save();
    ctx.fillStyle = "rgba(31, 41, 51, 0.06)";
    ctx.fillRect(left, y.getPixelForValue(30), right - left, y.getPixelForValue(-30) - y.getPixelForValue(30));
    ctx.restore();
  },
};

// Senkrechte Linie am aktuellen Zeitpunkt (Zeitschieber/Maus), in allen
// Diagrammen gleich -- die Brücke zwischen Karte und Zeitachse.
const cursorLinePlugin = {
  id: "diagCursor",
  afterDatasetsDraw(chart) {
    const j = chart.$diagJ;
    if (j == null) return;
    const x = chart.scales.x.getPixelForValue(j);
    const { top, bottom } = chart.chartArea;
    const ctx = chart.ctx;
    ctx.save();
    ctx.strokeStyle = "rgba(31, 41, 51, 0.6)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.restore();
  },
};

function mk(id, labels, datasets, yTitle, yOpt = {}, plugins = [], tipLabel = undefined) {
  charts[id]?.destroy();
  charts[id] = new Chart(el(id), {
    type: "line",
    data: { labels, datasets },
    plugins: [cursorLinePlugin, ...plugins],
    options: {
      animation: false,
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      // Maus über dem Diagramm schiebt den Zeitpunkt mit (Karte, Readout,
      // die anderen beiden Diagramme).
      onHover: (e, _els, chart) => {
        if (e.type === "mouseout") return;
        const { left, right } = chart.chartArea;
        if (e.x < left || e.x > right) return;
        const j = Math.round(chart.scales.x.getValueForPixel(e.x));
        if (Number.isFinite(j)) showIndex(chartIdx[Math.max(0, Math.min(chartIdx.length - 1, j))], id);
      },
      plugins: {
        legend: { labels: { color: "#3a3935", boxWidth: 14, boxHeight: 2, font: { size: 11 } } },
        tooltip: { callbacks: { title: (it) => `${it[0].label} UTC`, ...(tipLabel ? { label: tipLabel } : {}) } },
      },
      scales: {
        x: { ticks: { color: "#52514e", maxTicksLimit: 7, maxRotation: 0 }, grid: { color: "#eeede9" } },
        y: {
          title: { display: true, text: yTitle, color: "#52514e" },
          ticks: { color: "#52514e" }, grid: { color: "#eeede9" }, ...yOpt,
        },
      },
    },
  });
}
for (const id of ["chSep", "chSpd", "chDir"]) el(id).addEventListener("mouseleave", () => hoverEnd(id));

/** Zeitpunkt des Zeitschiebers auf Karte, Readout und Diagramme bringen.
 *  `source` = woher die Maus kommt ("map" | "gramet" | Diagramm-ID | null für
 *  den Schieber selbst); die übrigen Diagramme zeigen dann ihren Tooltip mit. */
function updateCursor(source = null) {
  if (!state.results || !cursor) return;
  const { gps, models } = state.results;
  const i = +el("tslider").value, p = gps[i];
  cursor.gps.setLatLng([p.lat, p.lon]);
  const ov = state.results.obs[i];
  const ovOk = ov && ov.spd > DIR_MIN_SPD;
  const lines = [
    `<b>${fmtT(p.tMs)} UTC</b> · ${fmtZ(p.z)}` +
    (ov ? ` · GPS ${fmtSpd(ov.spd)} nach ${Math.round(ov.dir)}°` : ""),
  ];
  for (const k of resultKeys()) {
    const r = models[k], d = r.points[Math.min(i, r.points.length - 1)], w = r.wind[i];
    cursor.models[k].setLatLng([d.lat, d.lon]);
    cursor.lines[k].setLatLngs([[p.lat, p.lon], [d.lat, d.lon]]);
    const after = i >= r.points.length ? " (nach Abbruch)" : "";
    lines.push(`${series(k).short}: ` +
      (w ? `${fmtSpd(w.spd)} nach ${Math.round(w.dir)}°` +
        (ovOk ? ` (Δ ${fmtDelta(angleDiff(w.dir, ov.dir))})` : "") + " · " : "") +
      `Ablage <b>${fmtDist(dist(p.lat, p.lon, d.lat, d.lon))}</b>${after}`);
  }
  el("readout").innerHTML = lines.join("<br>");
  drawRose(ov, resultKeys().map((k) => [k, models[k].wind[i]]));
  syncCharts(i, source);
  const path = cursorSync.getPath();
  if (path && source !== "gramet") cursorSync.setCursor(p.tMs / 1000 - path.waypoints[0].t, source || "slider");
}

const fmtDelta = (d) => `${d > 0 ? "+" : d < 0 ? "−" : "±"}${Math.abs(Math.round(d))}°`;

/** Kompassrose zum Zeitpunkt des Schiebers: GPS-Kurs (schwarz, blass wenn
 *  langsam, fehlt unter DIR_MIN_SPD) und Driftrichtung je Modell, alle als
 *  „wohin“-Pfeile vom Mittelpunkt aus. */
function drawRose(ov, winds) {
  const C = 42, R = 30;
  const tip = (dir, r) => [C + r * Math.sin(dir * D2R), C - r * Math.cos(dir * D2R)];
  const arrow = (dir, color, width, dash = "") => {
    const [x, y] = tip(dir, R);
    const head = [dir + 150, dir - 150].map((b) => {
      const [hx, hy] = [x + 7 * Math.sin(b * D2R), y - 7 * Math.cos(b * D2R)];
      return `${hx.toFixed(1)},${hy.toFixed(1)}`;
    });
    return `<line x1="${C}" y1="${C}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${color}" ` +
      `stroke-width="${width}" stroke-linecap="round"${dash ? ` stroke-dasharray="${dash}"` : ""}/>` +
      `<polygon points="${x.toFixed(1)},${y.toFixed(1)} ${head.join(" ")}" fill="${color}"/>`;
  };
  let svg = `<circle cx="${C}" cy="${C}" r="${R}" fill="#fff" stroke="#d6d5d0"/>`;
  for (const [d, t] of [[0, "N"], [90, "O"], [180, "S"], [270, "W"]]) {
    const [x1, y1] = tip(d, R - 4), [x2, y2] = tip(d, R);
    const [tx, ty] = tip(d, R + 7);
    svg += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#b5b4ae"/>` +
      `<text x="${tx}" y="${ty}" font-size="9" fill="#52514e" text-anchor="middle" dominant-baseline="central">${t}</text>`;
  }
  for (const [k, w] of winds) {
    if (w) svg += arrow(w.dir, series(k).color, 2, series(k).dash.split(" ").map((n) => n / 2).join(" "));
  }
  if (ov && ov.spd > DIR_MIN_SPD) svg += arrow(ov.dir, ov.spd < DIR_SURE_SPD ? fade(GPS_COLOR, 0.35) : GPS_COLOR, 3);
  svg += `<circle cx="${C}" cy="${C}" r="2.5" fill="${GPS_COLOR}"/>`;
  el("rose").innerHTML = svg;
}
el("tslider").addEventListener("input", () => updateCursor());

function syncCharts(i, source) {
  const j = chartJ(i);
  for (const [id, ch] of Object.entries(charts)) {
    ch.$diagJ = j;
    // Im Diagramm unter der Maus zeichnet Chart.js den Tooltip selbst.
    if (id === source) { ch.draw(); continue; }
    const active = source
      ? ch.data.datasets.flatMap((d, di) => (d.data[j] != null && ch.isDatasetVisible(di) ? [{ datasetIndex: di, index: j }] : []))
      : [];
    if (!active.length && !ch.getActiveElements().length) { ch.draw(); continue; }
    ch.setActiveElements(active);
    ch.tooltip.setActiveElements(active, { x: ch.scales.x.getPixelForValue(j), y: ch.chartArea.top });
    ch.update("none");
  }
}

// --- Maussync Karte <-> Diagramme -------------------------------------------
// Gemeinsame Größe ist der Index in den GPS-Track: Modellspur-Punkt i gehört
// zum selben Zeitpunkt wie GPS-Punkt i. Die Maus setzt den Zeitschieber --
// die Position bleibt also stehen, wenn sie die Spur bzw. das Diagramm
// verlässt; nur die mitgezeigten Tooltips verschwinden dann.
let hover = null, hoverQueued = false;

/** Zeitpunkt (GPS-Index) zeigen, höchstens einmal je Frame. */
function showIndex(i, source) {
  hover = { i, source };
  if (hoverQueued) return;
  hoverQueued = true;
  requestAnimationFrame(() => {
    hoverQueued = false;
    if (!state.results || !hover) return;
    if (hover.i != null) el("tslider").value = String(hover.i);
    updateCursor(hover.source);
  });
}

function hoverEnd(source) {
  if (hover?.source === source) showIndex(null, null);
}

// Trefferradius um die Spuren in Bildschirmpixeln.
const HIT_PX = 20;
let projCache = null;

/** Sichtbare Spuren (GPS + Modelle) in Layer-Pixeln, gecacht. Der Schlüssel
 *  aus Zoom, Pixelursprung und sichtbaren Ebenen deckt alles ab, was die
 *  Projektion oder die Auswahl ändern kann. */
function projectedTracks() {
  const r = state.results;
  if (!r) return null;
  const visible = resultKeys().filter((k) => map.hasLayer(layersOf(k).track));
  const withGps = map.hasLayer(gpsLayer);
  const o = map.getPixelOrigin();
  const key = `${map.getZoom()}|${o.x}|${o.y}|${withGps}|${visible.join()}`;
  if (projCache?.r !== r || projCache.key !== key) {
    const tracks = [...(withGps ? [r.gps] : []), ...visible.map((k) => r.models[k].points)];
    projCache = { r, key, tracks: tracks.map((pts) => pts.map((p) => map.latLngToLayerPoint([p.lat, p.lon]))) };
  }
  return projCache;
}

/** GPS-Index unter dem Zeiger: nächstliegendes Segment aller sichtbaren Spuren. */
function indexUnderPointer(pt, radius) {
  const proj = projectedTracks();
  if (!proj) return null;
  let best = radius * radius, hit = null;
  for (const pts of proj.tracks) {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const f = len2 > 0 ? Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / len2)) : 0;
      const ex = a.x + f * dx - pt.x, ey = a.y + f * dy - pt.y;
      const d2 = ex * ex + ey * ey;
      if (d2 < best) { best = d2; hit = f < 0.5 ? i - 1 : i; }
    }
  }
  return hit;
}

let mapPt = null, mapQueued = false;
map.on("mousemove", (e) => {
  if (!state.results) return;
  mapPt = e.layerPoint;
  if (mapQueued) return;
  mapQueued = true;
  requestAnimationFrame(() => {
    mapQueued = false;
    const i = indexUnderPointer(mapPt, HIT_PX);
    if (i != null) showIndex(i, "map"); else hoverEnd("map");
  });
});
map.on("mouseout", () => hoverEnd("map"));
// Antippen der Spur (Touch kennt kein Überfahren): Zeitpunkt setzen.
map.on("click", (e) => {
  if (!state.results) return;
  const i = indexUnderPointer(e.layerPoint, 30);
  if (i != null) showIndex(i, null);
});

// --- GRAMET entlang der Fahrt ------------------------------------------------
// Dasselbe Modul wie auf der Vorhersageseite (src/gramet.js, lazy geladen),
// nur ist der „Lauf“ hier der ausgewertete GPS-Abschnitt. Es gehört zum
// angezeigten Ergebnis, nicht zu den Eingaben: nach einer Änderung zeigt es
// wie Karte und Diagramme den vorigen Stand, mit Hinweisband.
let grametMod = null;
let grametStale = false;

/** Modellauswahl und Knopf: alle ICON-Modelle, deren Archiv und Gebiet die
 *  Fahrt abdecken; vorbelegt mit dem ersten, das auch gerechnet wurde. */
function syncGrametControls() {
  const r = state.results;
  if (!r) return;
  const sel = el("grametmodel");
  const cov = Object.fromEntries(MODEL_ORDER.map((k) => [k, coverage(k, r.gps)]));
  const usable = MODEL_ORDER.filter((k) => cov[k].ok);
  const want = usable.includes(sel.value) ? sel.value
    : usable.find((k) => r.models[k]) ?? usable[0] ?? "";
  sel.replaceChildren(...MODEL_ORDER.map((k) => {
    const o = new Option(cov[k].ok ? SHORT[k] : `${SHORT[k]} – ${cov[k].note}`, k);
    o.disabled = !cov[k].ok;
    return o;
  }));
  sel.value = want;
  sel.disabled = !usable.length;
  el("grametbtn").disabled = !usable.length;
  syncGrametLabel();
}

function syncGrametLabel() {
  el("grametbtn").textContent = el("gramet").hidden ? "GRAMET" : "GRAMET schließen";
}

function grametData() {
  const r = state.results, modelKey = el("grametmodel").value;
  // gramet.js merkt sich geladene Säulen je `r`-Objekt: eins je Modell, damit
  // ein Modellwechsel hin und zurück nichts neu lädt.
  r.gramet ??= {};
  if (!r.gramet[modelKey]) {
    // Die Wegachse zählt ganze Sekunden und muss ansteigen.
    let last = -Infinity;
    const points = r.gps.filter((p) => {
      const t = Math.round(p.tMs / 1000);
      if (t <= last) return false;
      last = t;
      return true;
    });
    r.gramet[modelKey] = { points };
  }
  const qne = r.altRef === "qne";
  return {
    // Ohne eigene Farbe nimmt meteokit sein kräftiges Magenta: das dunkle
    // GPS_COLOR der Karte ginge auf dem blauen Himmel unter.
    run: { r: r.gramet[modelKey], label: "GPS-Track", color: null },
    modelKey, duration: (r.gps.at(-1).tMs - r.gps[0].tMs) / 3600e3, direction: 1,
    dirLabel: qne ? "gefahren (Druckhöhe → NN umgerechnet)" : "gefahren",
    zoomLabel: "um die Fahrt",
    profileZ: qne ? heightsFromPressureAltitude : null,
  };
}

function hideGramet() {
  el("gramet").hidden = true;
  syncGrametLabel();
  if (cursorSync.getPath()) cursorSync.clearPath();
}

/** Offenes GRAMET nachziehen (neue Rechnung, anderes Modell). */
function refreshGramet() {
  if (el("gramet").hidden) return;
  if (el("grametbtn").disabled) hideGramet();
  else grametMod.update(grametData());
}

el("grametbtn").addEventListener("click", async () => {
  if (!el("gramet").hidden) { hideGramet(); return; }
  el("grametbtn").disabled = true;
  try {
    grametMod ??= await import("../gramet.js");
  } catch (err) {
    console.error(err);
    setStatus("GRAMET nicht ladbar – vermutlich gibt es eine neue Version. Bitte die Seite neu laden.", true);
    return;
  } finally {
    syncGrametControls();
  }
  if (!state.results || el("grametbtn").disabled) return; // inzwischen anderer Track
  grametMod.syncUnits({ height: unitState.height, wind: unitState.wind });
  grametMod.setStale(grametStale);
  grametMod.show(grametData()); // zeigt Ladehinweis und Fehler selbst im Panel
  syncGrametLabel();
});
el("grametmodel").addEventListener("change", refreshGramet);
// × im Panel
el("gramet").addEventListener("close", hideGramet);
// Beim Öffnen und Umschalten die Spuren in die freie Kartenfläche einpassen,
// beim Ziehen an der Höhe nicht (der Ausschnitt spränge sonst dauernd).
el("gramet").addEventListener("grametlayout", (e) => {
  if (e.detail.docked && e.detail.reason !== "resize" && state.results) fitResults();
});

/** Höhe des unten angedockten GRAMETs, 0 wenn zu oder in der Vollansicht. */
function grametDockHeight() {
  const g = el("gramet");
  if (g.hidden) return 0;
  const top = g.getBoundingClientRect().top, vh = window.innerHeight;
  return top > vh / 3 ? vh - top : 0;
}

// Zeiger im GRAMET -> Zeitpunkt auf Karte und Diagrammen (Gegenrichtung s.
// updateCursor). Verlässt er den Chart, bleibt der Zeitpunkt stehen.
let grametPath = null;
cursorSync.subscribe(({ source, at }) => {
  const path = cursorSync.getPath();
  if (path !== grametPath) {
    grametPath = path;
    if (path) updateCursor(); // frisch geladen: aktuellen Zeitpunkt zeigen
  } else if (source === "gramet" && at) {
    showIndex(indexAtTime(at.t * 1000), "gramet");
  } else if (!source) {
    hoverEnd("gramet");
  }
});

/** GPS-Index, der dem Zeitpunkt am nächsten liegt. */
function indexAtTime(tMs) {
  const { gps } = state.results;
  let lo = 0, hi = gps.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (gps[mid].tMs <= tMs) lo = mid; else hi = mid;
  }
  return tMs - gps[lo].tMs <= gps[hi].tMs - tMs ? lo : hi;
}

// --- Download (CSV / GeoJSON / GPX / KML) ---------------------------------
function csvText() {
  const { gps, models } = state.results;
  const keys = resultKeys();
  const zCol = state.results.altRef === "qne" ? "gps_druckhoehe_m" : "gps_hoehe_m_nn";
  const head = ["zeit_utc", "gps_lat", "gps_lon", zCol, "gps_v_ms", "gps_kurs_grad"];
  for (const c of keys.map((k) => series(k).csv)) {
    head.push(`${c}_lat`, `${c}_lon`, `${c}_ablage_m`, `${c}_wind_ms`, `${c}_driftrichtung_grad`);
  }
  const rows = [head.join(",")];
  gps.forEach((p, i) => {
    const ov = obsVel(gps, i);
    const row = [new Date(p.tMs).toISOString(), p.lat.toFixed(6), p.lon.toFixed(6), p.z.toFixed(1),
      ov ? ov.spd.toFixed(2) : "", ov ? ov.dir.toFixed(0) : ""];
    for (const k of keys) {
      const d = models[k].points[i], w = models[k].wind[i];
      row.push(d ? d.lat.toFixed(6) : "", d ? d.lon.toFixed(6) : "",
        d ? dist(p.lat, p.lon, d.lat, d.lon).toFixed(0) : "",
        w ? w.spd.toFixed(2) : "", w ? w.dir.toFixed(0) : "");
    }
    rows.push(row.join(","));
  });
  return rows.join("\n") + "\n";
}

/** Ergebnis in der neutralen Form für src/diagnose/export.js. */
function exportData() {
  const { gps, models, stats } = state.results;
  return {
    trackName: state.track.name || "",
    computedAt: state.results.computedAt,
    altRef: state.results.altRef || "amsl",
    gps,
    series: resultKeys().filter((k) => models[k].points.length).map((k) => ({
      key: series(k).csv, label: series(k).short, color: series(k).color, dash: series(k).dash,
      source: series(k).legend,
      points: models[k].points, wind: models[k].wind,
      status: models[k].status, reason: models[k].reason,
      belowShare: models[k].belowShare, stats: stats[k],
    })),
  };
}

const CSV_FORMAT = { ext: "csv", type: "text/csv" };

el("download").addEventListener("click", () => {
  if (!state.results) return;
  const fmt = el("downloadfmt").value;
  const f = fmt === "csv" ? CSV_FORMAT : HINDCAST_FORMATS[fmt] ?? CSV_FORMAT;
  const text = f === CSV_FORMAT ? csvText() : f.build(exportData());
  const base = (state.track.name || "fahrt").replace(/[^\w.-]+/g, "_");
  const day = new Date(state.results.gps[0].tMs).toISOString().slice(0, 10);
  saveBlob(text, f.type, `hindcast_${base}_${day}.${f.ext}`);
  persist();
});

// --- Datenquelle (wie Vorhersageseite) --------------------------------------
function hostLabel(base) {
  try { return new URL(base).host; } catch { return base; }
}
function updateSourceInfo() {
  const info = el("sourceinfo");
  const used = getApiSources().filter((x) => MODELS[x.key]);
  const fb = used.filter((x) => x.base !== API_BASE);
  info.textContent = fb.length ? ` · ⚠ Fallback: ${[...new Set(fb.map((x) => hostLabel(x.base)))].join(", ")}` : "";
  info.classList.toggle("fallback", fb.length > 0);
  info.title = used.map((x) => `${MODELS[x.key].label}: ${hostLabel(x.base)}`).join("\n");
}
onApiSourceChange(updateSourceInfo);

// --- Einheiten --------------------------------------------------------------
el("unitheight").value = unitState.height;
el("unitwind").value = unitState.wind;
el("unitdist").value = unitState.dist;
for (const id of ["unitheight", "unitwind", "unitdist"]) {
  el(id).addEventListener("change", () => {
    setUnits({ height: el("unitheight").value, wind: el("unitwind").value, dist: el("unitdist").value });
    persist();
    applyUnits();
  });
}

/** Alles mit Einheiten neu beschriften -- ohne neu einzupassen und ohne den
 *  Zeitschieber zurückzusetzen. Die CSV bleibt bewusst in SI (m, m/s). */
function applyUnits() {
  grametMod?.syncUnits({ height: unitState.height, wind: unitState.wind });
  if (!state.track) return;
  drawGps(false);
  updateFlightHint();
  if (!state.results) return;
  const keys = resultKeys();
  drawModelTracks(keys);
  drawArrows();
  renderStats(keys);
  drawCharts(keys);
  updateCursor();
}

// --- Bedienfeld: Breite (Desktop) -------------------------------------------
// Ziehgriff am linken Rand bzw. ⇔-Knopf; die Diagramme wachsen mit (CSS
// aspect-ratio, Chart.js folgt der Containergröße von selbst).
const PANEL_W_DEFAULT = 400, PANEL_W_MIN = 340;
const isSheet = () => window.matchMedia("(max-width: 700px), (max-height: 500px)").matches;
const panelMax = () => Math.max(PANEL_W_MIN, Math.min(1100, window.innerWidth - 80));

function setPanelWidth(w, store = true) {
  panelW = Math.round(Math.max(PANEL_W_MIN, Math.min(panelMax(), w)));
  // am <body>, weil sich auch das GRAMET danach ausrichtet
  document.body.style.setProperty("--panel-w", `${panelW}px`);
  el("panelwide").setAttribute("aria-pressed", String(panelW > PANEL_W_DEFAULT + 20));
  placeResizeHandle();
  if (store) persist();
}

/** Griff an den linken Panelrand legen. Er liegt außerhalb des Panels (das
 *  scrollt), muss Höhe und Lage also nachgeführt bekommen. */
function placeResizeHandle() {
  const h = el("panelresize");
  h.hidden = isSheet();
  if (h.hidden) return;
  const pr = el("panel").getBoundingClientRect();
  h.style.left = `${pr.left - 5}px`;
  h.style.top = `${pr.top}px`;
  h.style.height = `${pr.height}px`;
}

{
  const h = el("panelresize");
  let drag = null;
  h.addEventListener("pointerdown", (e) => {
    drag = { x: e.clientX, w: panelW };
    h.setPointerCapture(e.pointerId);
    h.classList.add("dragging");
    document.body.classList.add("resizing");
  });
  h.addEventListener("pointermove", (e) => {
    // Panel hängt rechts -- nach links ziehen macht es breiter.
    if (drag) setPanelWidth(drag.w + (drag.x - e.clientX), false);
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    h.classList.remove("dragging");
    document.body.classList.remove("resizing");
    persist();
  };
  h.addEventListener("pointerup", end);
  h.addEventListener("pointercancel", end);
  h.addEventListener("dblclick", () => setPanelWidth(PANEL_W_DEFAULT));
}
el("panelwide").addEventListener("click", () => {
  const wide = Math.min(panelMax(), Math.max(640, Math.round(window.innerWidth * 0.45)));
  setPanelWidth(panelW > PANEL_W_DEFAULT + 20 ? PANEL_W_DEFAULT : wide);
});
new ResizeObserver(placeResizeHandle).observe(el("panel"));
window.addEventListener("resize", () => setPanelWidth(panelW, false));
setPanelWidth(Number.isFinite(saved.panelWidth) ? saved.panelWidth : PANEL_W_DEFAULT, false);

// --- Mobiles Bedienfeld -----------------------------------------------------
el("paneltoggle").addEventListener("click", () => {
  const collapsed = !el("panel").classList.contains("collapsed");
  el("panel").classList.toggle("collapsed", collapsed);
  el("paneltoggle").textContent = collapsed ? "▴" : "▾";
  el("paneltoggle").setAttribute("aria-expanded", String(!collapsed));
});

renderModelList();
renderRunList();
loadArchives();
