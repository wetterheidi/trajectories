// Vergleichs-Windfeld für die Diagnose: Wind auf Druckflächen plus 10 m aus
// den öffentlichen Open-Meteo-Daten -- bewusst modellunabhängig (alles, was
// Open-Meteo dort hostet: ICON, ECMWF IFS, GFS, UKMO, AROME …). Zweck ist der
// Vergleich „wie viel bringen die nativen Modelllevel?“ bzw. „wie schneidet
// ein anderes Modell ab?“. Der Modelllevel-Rechenkern (src/windfield.js)
// bleibt davon unberührt.
//
// Datenquellen (Stand 2026-12, per Stichprobe geprüft):
// - S3-Bucket (Modelle mit `s3` unten, s. s3columns.js): ohne Aufruflimits,
//   Archiv seit Ende 2023/Anfang 2024. Gerechnet wird genau wie mit der API;
//   nur liegt ECMWF dort 3-stündlich (hier linear dazwischen, die API
//   interpoliert selbst auf Stunden).
// - historical-forecast-api (übrige Modelle): aneinandergesetzte jüngste Läufe, für alle
//   Modelle oben mindestens bis 2026-06 zurück und bis zum laufenden Tag.
//   Gegenstück zum Archiv des Modelllevel-Servers.
// - single-runs-api: einzelne Läufe (`run=`), nur mit forecast_hours statt
//   start/end_date. Hier schon angebunden (Option `run`), die Laufauswahl in
//   der Oberfläche ist aber noch nicht freigeschaltet.
//
// Vertikal: 10-m-Wind auf DEM-Höhe + 10 m, darüber die Druckflächen auf ihrer
// geopotenziellen Höhe, linear in der Höhe. Druckflächen unter dem Modell-
// boden (p >= Bodendruck) liefert die API extrapoliert (z. B. 1000 hPa auf
// 186 m in den Alpen) -- die werden verworfen. Horizontal bilinear auf einem
// regelmäßigen Gitter in Modellauflösung (cell_selection=nearest holt je
// Gitterpunkt die nächste Modellzelle), zeitlich linear zwischen den Terminen.
// Für Druckhöhen-Tracks (ADS-B) gibt windAt mit pHpa den Wind auf einer
// Druckfläche: deren Höhe je Säule in ln p zwischen Bodendruck und Flächen.

import { MODELS } from "../config.js";
import { S3Columns } from "./s3columns.js";

const HIST_API = "https://historical-forecast-api.open-meteo.com";
const RUN_API = "https://single-runs-api.open-meteo.com";

// Alle Druckflächen, die Open-Meteo anbietet (bis 200 hPa); welche ein
// Modell wirklich hat, zeigt sich an den Werten (fehlende kommen als null).
const LEVELS = [1000, 975, 950, 925, 900, 875, 850, 825, 800, 775, 750, 700, 650, 600, 550, 500,
  450, 400, 350, 300, 250, 200];

// Höchstens so viele Orte je Anfrage. Die freie API zählt je Ort und je
// angefangene 10 Variablen einen Aufruf (Limits: 600/min, 5000/h,
// 10000/Tag) -- eine ICON-D2-Fahrt mit ~150 Gitterpunkten und 11 Flächen
// kostet so rund 600 Aufrufe. Deshalb wird sparsam nachgeladen (nur
// fehlende Ecken) und beim Minutenlimit gewartet statt abgebrochen.
const MAX_POINTS = 40;
const MAX_POINTS_S3 = 120; // kein Kontingent, nur Häppchen für Fortschritt und Abbruch

// grid = Gitterweite in Grad, auf dem hier interpoliert wird (≈ Modellauflösung).
// s3 = Modell in ../config.js, dessen S3-Dateien statt der API gelesen werden.
export const PL_MODELS = {
  icon_d2: { label: "ICON-D2", tiny: "D2", grid: 0.02 },
  icon_eu: { label: "ICON-EU", tiny: "EU", grid: 0.0625 },
  icon_global: { label: "ICON Global", tiny: "Glob", grid: 0.125 },
  ecmwf_ifs025: { label: "ECMWF IFS 0,25°", tiny: "IFS", grid: 0.25, s3: "ecmwf_ifs025" },
  gfs_seamless: { label: "GFS (NOAA)", tiny: "GFS", grid: 0.25, s3: "gfs025" },
  ukmo_seamless: { label: "UKMO (Met Office)", tiny: "UKMO", grid: 0.09 },
  meteofrance_arome_france: { label: "AROME France", tiny: "AROME", grid: 0.025, s3: "arome_france" },
  knmi_harmonie_arome_europe: { label: "HARMONIE-AROME (KNMI)", tiny: "HARM", grid: 0.025 },
  // NOAA RRFS (Nachfolger von HRRR/NAM). Gitterweiten aus den Zellzentren,
  // die Open-Meteo liefert (Lambert-Gitter, ~3 km bzw. ~12 km). Archiv auf
  // der Historical-Forecast-API erst ab ca. 2026-10.
  ncep_rrfs_conus: { label: "RRFS CONUS (NOAA)", tiny: "RRFS", grid: 0.026 },
  ncep_rrfs_north_america: { label: "RRFS North America (NOAA)", tiny: "RRFS-NA", grid: 0.11 },
};

/** Standardatmosphäre: Höhe (m) einer Druckfläche, nur für die Levelauswahl. */
const stdHeight = (p) => 44330.8 * (1 - (p / 1013.25) ** 0.190263);

/** Druckflächen bis eine Fläche oberhalb der höchsten Fahrthöhe + Puffer
 *  (Hoch/Tief verschieben die Flächen um einige hundert Meter). */
export function levelsFor(zMax, levels = LEVELS) {
  const out = [];
  for (const p of levels) {
    out.push(p);
    if (stdHeight(p) > zMax + 1000) break;
  }
  return out;
}

const AHEAD_CELLS = [1.5, 3, 4.5, 6]; // S3, feine Gitter: so weit in Windrichtung vorausladen

const D2R = Math.PI / 180;
/** Warten, durch das AbortSignal abbrechbar. */
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => {
    clearTimeout(t);
    reject(Object.assign(new Error("Abgebrochen"), { name: "AbortError" }));
  }, { once: true });
});
const dateOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Gemeinsamer Abruf: Datumsfenster (Archiv) oder Einzellauf. */
async function fetchOM(coords, hourly, { model, run, tMinMs, tMaxMs, signal, fetchImpl = fetch.bind(globalThis), onWait }) {
  const q = new URLSearchParams({
    latitude: coords.map((c) => c[0].toFixed(5)).join(","),
    longitude: coords.map((c) => c[1].toFixed(5)).join(","),
    hourly: hourly.join(","),
    models: model,
    wind_speed_unit: "ms",
    timeformat: "unixtime",
    cell_selection: "nearest",
  });
  let base = HIST_API;
  if (run) {
    // Einzellauf: kein start/end_date erlaubt, nur Stunden ab Laufbeginn.
    base = RUN_API;
    q.set("run", new Date(run).toISOString().slice(0, 16));
    q.set("forecast_hours", String(Math.max(1, Math.ceil((tMaxMs - run) / 3600e3) + 2)));
  } else {
    q.set("start_date", dateOf(tMinMs - 3600e3));
    q.set("end_date", dateOf(tMaxMs + 3600e3));
  }
  for (let attempt = 0; ; attempt++) {
    let resp;
    try {
      resp = await fetchImpl(`${base}/v1/forecast?${q}`, { signal });
    } catch (err) {
      if (err.name === "AbortError" || attempt >= 2) throw err.name === "AbortError" ? err
        : new Error("Open-Meteo nicht erreichbar – bitte erneut versuchen.");
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (resp.status >= 500 && attempt < 2) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    const data = await resp.json().catch(() => null);
    if (resp.status === 429) {
      // Minutenlimit: warten lohnt sich. Stunden-/Tageslimit: nicht.
      const why = data?.reason || "Limit erreicht";
      if (/minut/i.test(why) && attempt < 4) {
        onWait?.(60);
        await sleep(61000, signal);
        continue;
      }
      throw new Error(`Open-Meteo-Kontingent erschöpft (${why}) – bitte später erneut versuchen.`);
    }
    if (!resp.ok || !data || data.error) throw new Error(`Open-Meteo: ${data?.reason || `HTTP ${resp.status}`}`);
    return Array.isArray(data) ? data : [data];
  }
}

/** Liegt der Fahrtabschnitt in Raum und Zeit im Datenbestand des Modells?
 *  Prüft den 10-m-Wind an Start und Ende (eine kleine Anfrage). */
export async function probePressureModel(modelKey, a, b, { run = null, signal, s3Opts } = {}) {
  const { s3, grid: g } = PL_MODELS[modelKey];
  if (s3 && !run) {
    // Ein Gitterpunkt je Ende; der Termin davor bzw. danach muss Werte haben.
    const at = async (p, last) => {
      const src = new S3Columns(s3, s3Opts);
      await src.init(p.tMs, p.tMs);
      const w = await src.wind10(Math.round(p.lat / g), Math.round(p.lon / g));
      const i = last && p.tMs / 1000 > src.times[0] ? 1 : 0;
      return w[i] != null;
    };
    const [start, end] = await Promise.all([at(a, false), at(b, true)]);
    signal?.throwIfAborted();
    if (!start && !end) return { ok: false, note: "keine Daten für Ort/Zeit" };
    if (!start) return { ok: false, note: "Start außerhalb der Daten" };
    if (!end) return { ok: false, note: "Ende außerhalb der Daten" };
    return { ok: true, note: "Open-Meteo-Archiv (S3)" };
  }
  const res = await fetchOM([[a.lat, a.lon], [b.lat, b.lon]], ["wind_speed_10m"], {
    model: modelKey, run, tMinMs: a.tMs, tMaxMs: b.tMs, signal,
  });
  const has = (r, tMs, round) => {
    const t = r.hourly?.time || [], v = r.hourly?.wind_speed_10m || [];
    const want = round(tMs / 3600e3) * 3600;
    const i = t.indexOf(want);
    return i >= 0 && v[i] != null;
  };
  if (!has(res[0], a.tMs, Math.floor) && !has(res[1], b.tMs, Math.ceil)) {
    // Weder Start noch Ende: Zeit oder Gebiet passt nicht.
    return { ok: false, note: "keine Daten für Ort/Zeit" };
  }
  if (!has(res[0], a.tMs, Math.floor)) return { ok: false, note: "Start außerhalb der Daten" };
  if (!has(res[1], b.tMs, Math.ceil)) return { ok: false, note: "Ende außerhalb der Daten" };
  return { ok: true, note: run ? "Einzellauf" : "Open-Meteo-Archiv" };
}

export class PressureField {
  constructor(modelKey, { run = null, signal = null, fetchImpl, onWait, s3Opts } = {}) {
    this.m = PL_MODELS[modelKey];
    if (!this.m) throw new Error(`Unbekanntes Druckflächenmodell: ${modelKey}`);
    this.modelKey = modelKey;
    this.run = run; // ms des Laufbeginns oder null = Archiv
    this.signal = signal;
    this.fetchImpl = fetchImpl;
    this.onWait = onWait; // (Sekunden) -> void, beim Warten aufs Minutenlimit
    this.points = new Map(); // "iLat,iLon" -> Säule
    this.pending = new Map();
    this.times = null;
    this.stepSec = 3600;
    // Einzelläufe gibt es nur über die API.
    this.s3 = this.m.s3 && !run ? new S3Columns(this.m.s3, s3Opts) : null;
  }

  init(zMax, tMinMs, tMaxMs) {
    // S3: nur Flächen, die das Modell hat -- fehlende Dateien kosten Anfragen.
    const have = this.s3 && MODELS[this.m.s3].levels;
    this.levels = levelsFor(zMax, have ? LEVELS.filter((p) => have.includes(p)) : LEVELS);
    this.tMinMs = tMinMs;
    this.tMaxMs = tMaxMs;
  }

  vars() {
    const v = ["surface_pressure", "wind_speed_10m", "wind_direction_10m"];
    for (const p of this.levels) v.push(`wind_speed_${p}hPa`, `wind_direction_${p}hPa`, `geopotential_height_${p}hPa`);
    return v;
  }

  idx(lat, lon) {
    const g = this.m.grid;
    return [Math.floor(lat / g + 1e-9), Math.floor(lon / g + 1e-9)];
  }

  /** Gitterpunkte entlang des GPS-Tracks vorab in wenigen großen Anfragen
   *  holen -- die Modellspur bleibt meist in diesem Korridor. */
  async prefetch(track, onProgress) {
    const want = new Map();
    for (const p of track) {
      const [a, b] = this.idx(p.lat, p.lon);
      for (const [x, y] of [[a, b], [a + 1, b], [a, b + 1], [a + 1, b + 1]]) want.set(`${x},${y}`, [x, y]);
    }
    const cells = [...want.values()];
    const n = this.s3 ? MAX_POINTS_S3 : MAX_POINTS;
    for (let i = 0; i < cells.length; i += n) {
      await this.load(cells.slice(i, i + n));
      onProgress?.(Math.min(1, (i + n) / cells.length));
    }
  }

  /** Fehlende Gitterpunkte laden (parallele Aufrufer warten auf dieselbe Anfrage). */
  async load(cells) {
    const missing = cells.filter(([a, b]) => !this.points.has(`${a},${b}`) && !this.pending.has(`${a},${b}`));
    if (missing.length) {
      const g = this.m.grid;
      const job = this.s3 ? this.loadS3(missing) : (async () => {
        for (let i = 0; i < missing.length; i += MAX_POINTS) {
          const chunk = missing.slice(i, i + MAX_POINTS);
          const res = await fetchOM(chunk.map(([a, b]) => [a * g, b * g]), this.vars(), {
            model: this.modelKey, run: this.run, tMinMs: this.tMinMs, tMaxMs: this.tMaxMs,
            signal: this.signal, fetchImpl: this.fetchImpl, onWait: this.onWait,
          });
          res.forEach((r, j) => this.store(chunk[j], r));
        }
      })();
      for (const [a, b] of missing) this.pending.set(`${a},${b}`, job);
      try { await job; } finally { for (const [a, b] of missing) this.pending.delete(`${a},${b}`); }
    }
    const waits = cells.map(([a, b]) => this.pending.get(`${a},${b}`)).filter(Boolean);
    if (waits.length) await Promise.all(waits);
  }

  async loadS3(cells) {
    this.s3Ready ||= this.s3.init(this.tMinMs, this.tMaxMs);
    await this.s3Ready;
    this.signal?.throwIfAborted();
    this.times = this.s3.times;
    this.stepSec = this.s3.stepSec;
    await Promise.all(cells.map(async ([a, b]) => {
      this.points.set(`${a},${b}`, await this.s3.column(a, b, this.levels));
    }));
    this.signal?.throwIfAborted();
  }

  store([a, b], r) {
    const h = r.hourly || {};
    if (!this.times) this.times = h.time;
    const uv = (spd, dir) => spd.map((s, i) => (s == null || dir[i] == null ? null
      : [-s * Math.sin(dir[i] * D2R), -s * Math.cos(dir[i] * D2R)]));
    this.points.set(`${a},${b}`, {
      elev: r.elevation,
      psfc: h.surface_pressure || [],
      w10: uv(h.wind_speed_10m || [], h.wind_direction_10m || []),
      lev: this.levels.map((p) => ({
        p,
        z: h[`geopotential_height_${p}hPa`] || [],
        w: uv(h[`wind_speed_${p}hPa`] || [], h[`wind_direction_${p}hPa`] || []),
      })),
    });
  }

  /** Wind (u, v) in Höhe z (m NN) an einer Gittersäule zum Termin ti. */
  column(pt, ti, z) {
    const z10 = pt.elev + 10, w10 = pt.w10[ti];
    if (!w10 || !Number.isFinite(z10)) return null;
    if (z <= z10) return { u: w10[0], v: w10[1] };
    const ps = pt.psfc[ti];
    let zLo = z10, wLo = w10;
    for (const l of pt.lev) {
      const zl = l.z[ti], wl = l.w[ti];
      // Unter dem Boden extrapolierte Flächen und fehlende Werte überspringen.
      if (zl == null || !wl || zl <= zLo || (ps != null && l.p >= ps)) continue;
      if (z <= zl) {
        const f = (z - zLo) / (zl - zLo);
        return { u: wLo[0] + f * (wl[0] - wLo[0]), v: wLo[1] + f * (wl[1] - wLo[1]) };
      }
      zLo = zl; wLo = wl;
    }
    return { top: true };
  }

  /** Geometrische Höhe (m NN) der Druckfläche pHpa an einer Gittersäule zur
   *  Stunde ti: in ln p zwischen Boden (Bodendruck auf Geländehöhe) und den
   *  Druckflächen über Grund interpoliert. Druck über dem Bodendruck ->
   *  Geländehöhe (dort gilt der 10-m-Wind) und below. */
  heightOfPressure(pt, ti, pHpa) {
    const ps = pt.psfc[ti];
    if (ps == null || !Number.isFinite(pt.elev)) return null;
    if (pHpa >= ps) return { z: pt.elev, below: true };
    let pLo = ps, zLo = pt.elev;
    for (const l of pt.lev) {
      const zl = l.z[ti];
      if (zl == null || l.p >= pLo || zl <= zLo) continue;
      if (pHpa >= l.p) {
        const f = Math.log(pLo / pHpa) / Math.log(pLo / l.p);
        return { z: zLo + f * (zl - zLo), below: false };
      }
      pLo = l.p; zLo = zl;
    }
    return { top: true };
  }

  /** S3 auf feinem Gitter: die nächsten Zellen in Windrichtung schon holen,
   *  sonst wartet die Spur außerhalb des Korridors an jeder Zelle neu. */
  lookAhead(lat, lon, u, v) {
    const g = this.m.grid, cell = this.idx(lat, lon).join(), speed = Math.hypot(u, v);
    if (!this.s3 || g > 0.1 || speed < 0.5 || cell === this.aheadFrom) return;
    this.aheadFrom = cell;
    const cells = AHEAD_CELLS.flatMap((d) => {
      const [a, b] = this.idx(lat + (v / speed) * d * g, lon + (u / speed) * d * g / Math.cos(lat * D2R));
      return [[a, b], [a + 1, b], [a, b + 1], [a + 1, b + 1]];
    });
    const unique = [...new Map(cells.map((c) => [c.join(), c])).values()];
    this.load(unique).catch(() => { /* wird bei Bedarf erneut geholt */ });
  }

  /** Wind in Höhe z (m NN) -- oder, mit pHpa, auf dieser Druckfläche (dann
   *  wird z ignoriert und die Höhe der Fläche je Säule und Stunde bestimmt). */
  async windAt(lat, lon, z, tMs, pHpa = null) {
    const g = this.m.grid;
    const [a, b] = this.idx(lat, lon);
    const corners = [[a, b], [a + 1, b], [a, b + 1], [a + 1, b + 1]];
    // Modellspur verlässt den vorgeladenen Korridor: nur die fehlenden Ecken
    // nachladen -- jede Anfrage ist schnell, jeder Gitterpunkt kostet Kontingent.
    if (corners.some(([x, y]) => !this.points.has(`${x},${y}`))) await this.load(corners);
    const t = tMs / 1000, times = this.times;
    if (!times?.length || t < times[0] || t > times.at(-1)) return { error: "Ende des Datenzeitraums erreicht" };
    const ti = Math.min(Math.floor((t - times[0]) / this.stepSec), times.length - 2);
    const tw = (t - times[ti]) / this.stepSec;
    const fy = lat / g - a, fx = lon / g - b;
    const wts = [(1 - fy) * (1 - fx), fy * (1 - fx), (1 - fy) * fx, fy * fx];
    let U = 0, V = 0, E = 0, B = 0;
    const TOP = { error: "über der obersten verfügbaren Druckfläche" };
    const NODATA = { error: "keine Daten (außerhalb des Modellgebiets?)" };
    for (let k = 0; k < 4; k++) {
      const pt = this.points.get(`${corners[k][0]},${corners[k][1]}`);
      let z0 = z, z1 = z;
      if (pHpa != null) {
        const h0 = this.heightOfPressure(pt, ti, pHpa), h1 = this.heightOfPressure(pt, ti + 1, pHpa);
        if (h0?.top || h1?.top) return TOP;
        if (!h0 || !h1) return NODATA;
        z0 = h0.z; z1 = h1.z;
        B += wts[k] * (h0.below || h1.below ? 1 : 0);
      }
      const c0 = this.column(pt, ti, z0), c1 = this.column(pt, ti + 1, z1);
      if (c0?.top || c1?.top) return TOP;
      if (!c0 || !c1) return NODATA;
      U += wts[k] * (c0.u + tw * (c1.u - c0.u));
      V += wts[k] * (c0.v + tw * (c1.v - c0.v));
      E += wts[k] * pt.elev;
    }
    this.lookAhead(lat, lon, U, V);
    // below: GPS-Höhe unter dem (DEM-)Gelände bzw. Druckfläche unter dem
    // Boden (überwiegend) -- dann gilt der 10-m-Wind.
    return { u: U, v: V, below: pHpa != null ? B > 0.5 : z < E };
  }
}
