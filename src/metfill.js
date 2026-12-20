/**
 * Bewölkung (CLC), Wetter (WW) und Vertikalgeschwindigkeit (w) an den
 * Zeitmarken nachholen, wenn der Trajektorien-Server sie nicht liefert
 * (CLC/WW nur mit „Zusatzparameter“, w immer, sobald die Modelllevel-API
 * eine w-Variable anbietet – wie im Browser-Rechenweg).
 *
 * Hintergrund: Mit `backend=auto` rechnet der Server auf dem lokalen
 * OM-Datensatz, der (noch) kein `cloud_cover_levelN` / `weather_code`
 * enthält (python/trajectories/windfield.py). T/Td/RH/p kommen trotzdem,
 * CLC und WW fehlen dann. Sobald der Server sie liefert, findet diese
 * Funktion nichts mehr zu tun.
 *
 * Werte wie im Browser-Rechenweg (windfield.js), aber schlanker: je Marke
 * der nächste Gitterpunkt (`cell_selection=nearest`) statt bilinear über vier
 * Ecken – an Zeitmarken genügt das, und es hält die Abrufe klein.
 * - CLC: linear in der Höhe über Grund zwischen den Modellleveln und linear
 *   zwischen den Stundenterminen.
 * - WW: nächste Stunde (Kategorie, nicht mitteln), dazu T und RH in 2 m
 *   desselben Termins für Schneeregen (meteokit/precipphase). Liefert der
 *   Server WW, aber keine 2-m-Werte, werden nur diese nachgeholt.
 * - w: wie CLC linear in AGL und Zeit, Einheit aus der Antwort (m/s).
 *
 * Startmarke: Ältere Serverstände setzen keine Marke am Startzeitpunkt
 * (erst nach dem ersten Intervall). Dann fehlt im Trajektorienverlauf der
 * Anfang. addMissingStartMarkers() legt sie am ersten Bahnpunkt an; Wind,
 * T/Td/RH und p kommen dafür ebenfalls aus der Modelllevel-API (u/v und T
 * linear, p logarithmisch in der Höhe, Td/RH aus q wie windfield.js).
 */
import { fetchWithFallback } from "meteokit/apifetch";
import { codePhase } from "meteokit/precipphase";
import { API_BASES, MODELS } from "./config.js";
import { dewpointC, relativeHumidityPct } from "./windfield.js";

const POINTS_PER_REQUEST = 10;   // wie windfield.js
const CONCURRENCY = 3;
const round5 = (x) => Math.round(x * 1e5) / 1e5;
const firstFinite = (a) => (Array.isArray(a) ? a.find(Number.isFinite) ?? null : null);

const needsMet = (m) => !!m.met && (!Number.isFinite(m.met.clc) || !Number.isFinite(m.met.ww));
// 2-m-Werte braucht nur, wer Regen oder Schnee im Code hat
const needsPhase = (m) => ["rain", "snow"].includes(codePhase(m.met?.ww)) &&
  (!Number.isFinite(m.met.t2m) || !Number.isFinite(m.met.rh2m));
const needsWind = (m) => !Number.isFinite(m.u) || !Number.isFinite(m.v);
const needsThermo = (m) => !!m.met && (!Number.isFinite(m.met.t) || !Number.isFinite(m.met.p));

/**
 * Fehlende Marke am Startzeitpunkt (erster Bahnpunkt) ergänzen – noch ohne
 * Werte; fillMissingMet() befüllt sie. @returns Anzahl ergänzter Marken
 */
export function addMissingStartMarkers(runs, { metExtras = false, mode = null } = {}) {
  let n = 0;
  for (const run of runs) {
    const p0 = run.r.points[0];
    if (!p0 || !Number.isFinite(p0.tMs)) continue;
    if (run.r.markers.some((m) => m.tMs === p0.tMs)) continue;
    run.r.markers.unshift({
      lat: p0.lat, lon: p0.lon, tMs: p0.tMs, z: p0.z ?? null,
      u: NaN, v: NaN, w: null,
      // Starthöhe über Grund ist bei AGL-Läufen bekannt, sonst aus z (s. u.)
      heightAglM: mode === "agl" && Number.isFinite(run.heightM) ? run.heightM : null,
      met: metExtras ? { t: null, td: null, rh: null, p: null, clc: null, ww: null, t2m: null, rh2m: null } : null,
      synthetic: true,
    });
    n++;
  }
  return n;
}

/** Ergänzte Startmarken wieder entfernen, die keinen Wind bekommen haben. */
export function dropIncompleteStartMarkers(runs) {
  for (const run of runs) run.r.markers = run.r.markers.filter((m) => !m.synthetic || !needsWind(m));
}
const needsW = (m, wPrefix) => !!wPrefix && !Number.isFinite(m.w);

/** Marken, denen etwas fehlt (CLC/WW bei Zusatzparametern, w bei bekannter w-Variable). */
export function markersMissingMet(runs, { wPrefix = null } = {}) {
  const out = [];
  for (const run of runs) {
    for (const m of run.r.markers) {
      if (needsMet(m) || needsPhase(m) || needsW(m, wPrefix) || needsWind(m) || needsThermo(m)) out.push(m);
    }
  }
  return out;
}

function unitFactor(unit) {
  if (unit === "km/h") return 1 / 3.6;
  if (unit === "cm/s") return 0.01;
  return 1;
}

/** Wert in der Höhe z (AGL) aus einer Säule [[h, v], …] (h aufsteigend). */
function atHeight(col, z) {
  if (!col.length) return NaN;
  if (z <= col[0][0]) return col[0][1];
  if (z >= col[col.length - 1][0]) return col[col.length - 1][1];
  const k = col.findIndex(([hh]) => hh >= z);
  const [h0, v0] = col[k - 1], [h1, v1] = col[k];
  return h1 > h0 ? v0 + ((z - h0) / (h1 - h0)) * (v1 - v0) : v0;
}

async function request(model, coords, vars, startDate, endDate, signal) {
  const params = new URLSearchParams({
    latitude: coords.map((c) => round5(c[0])).join(","),
    longitude: coords.map((c) => round5(c[1])).join(","),
    hourly: vars.join(","),
    models: model.apiModel,
    timeformat: "unixtime",
    start_date: startDate,
    end_date: endDate,
    cell_selection: "nearest",
  });
  const resp = await fetchWithFallback(API_BASES, `/v1/forecast?${params}`, { signal, sourceKey: model.apiModel });
  const body = await resp.text();
  let data;
  try { data = JSON.parse(body); } catch { throw new Error(`Serverfehler: ${body.slice(0, 120)}`); }
  if (!resp.ok || data.error) throw new Error(data.reason ? `API-Fehler: ${data.reason.slice(0, 120)}` : `API-Fehler ${resp.status}`);
  return Array.isArray(data) ? data : [data];
}

/** Wert eines Levels zur Zeit t (linear zwischen Stundenterminen). */
function atTime(arr, times, t) {
  if (!arr || !times?.length) return NaN;
  if (t <= times[0]) return arr[0] ?? NaN;
  const last = times.length - 1;
  if (t >= times[last]) return arr[last] ?? NaN;
  const i = Math.min(Math.floor((t - times[0]) / 3600), last - 1);
  const f = (t - times[i]) / 3600;
  const a = arr[i], b = arr[i + 1];
  return Number.isFinite(a) && Number.isFinite(b) ? a + f * (b - a) : NaN;
}

/**
 * Ergänzt m.met.clc, m.met.ww und T/RH in 2 m an den Marken (in place).
 * @returns {Promise<number>} Anzahl ergänzter Marken
 */
export async function fillMissingMet(runs, modelKey, { signal, wPrefix = null } = {}) {
  const markers = markersMissingMet(runs, { wPrefix });
  const model = MODELS[modelKey];
  if (!markers.length || !model) return 0;

  const tMs = markers.map((m) => m.tMs);
  const startDate = new Date(Math.min(...tMs) - 3600e3).toISOString().slice(0, 10);
  const endDate = new Date(Math.max(...tMs) + 3600e3).toISOString().slice(0, 10);

  // Levelfenster: Sondierung an der ersten Marke, bis über die höchste Marke
  // (Puffer wie windfield.js für konstante Höhe).
  // Höhe über Grund: vom Server (height_agl_m) oder – fehlt sie, etwa auf
  // dem OM-Backend ohne Gelände an den Marken – aus der Höhe über NN;
  // für das Levelfenster genügt dabei die Höhe über NN als obere Schranke.
  const agl = markers.map((m) => (Number.isFinite(m.heightAglM) ? m.heightAglM : m.z)).filter(Number.isFinite);
  const requiredTop = ((agl.length ? Math.max(...agl) : 3000) + 1200) * 1.3;
  const probeVars = [];
  for (let l = 1; l <= model.nLevels; l++) probeVars.push(`height_agl_level${l}`);
  const [probe] = await request(model, [[markers[0].lat, markers[0].lon]], probeVars, startDate, startDate, signal);
  const levels = [];
  for (let l = model.nLevels; l >= 1; l--) {
    levels.push(l);
    const h = firstFinite(probe.hourly?.[`height_agl_level${l}`]);
    if (h != null && h >= requiredTop) break;
  }
  const wantMet = markers.some(needsMet);
  const wantW = markers.some((m) => needsW(m, wPrefix));
  const wantWind = markers.some(needsWind);
  const wantThermo = markers.some(needsThermo);
  const vars = wantMet ? ["weather_code"] : [];
  if (wantMet || markers.some(needsPhase)) vars.push("temperature_2m", "relative_humidity_2m");
  for (const l of levels) {
    vars.push(`height_agl_level${l}`);
    if (wantMet) vars.push(`cloud_cover_level${l}`);
    if (wantW) vars.push(`${wPrefix}_level${l}`);
    if (wantWind) vars.push(`wind_u_component_level${l}`, `wind_v_component_level${l}`);
    if (wantThermo) vars.push(`temperature_level${l}`, `specific_humidity_level${l}`, `pressure_level${l}`);
  }

  const chunks = [];
  for (let i = 0; i < markers.length; i += POINTS_PER_REQUEST) chunks.push(markers.slice(i, i + POINTS_PER_REQUEST));
  let filled = 0, next = 0;
  async function worker() {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      const res = await request(model, chunk.map((m) => [m.lat, m.lon]), vars, startDate, endDate, signal);
      res.forEach((d, j) => {
        const m = chunk[j];
        const h = d.hourly || {};
        const times = h.time || [];
        const t = m.tMs / 1000;
        // WW: nächste Stunde, T und RH in 2 m zum selben Termin
        if (m.met && times.length) {
          const ti = Math.max(0, Math.min(Math.round((t - times[0]) / 3600), times.length - 1));
          const ww = h.weather_code?.[ti];
          if (!Number.isFinite(m.met.ww) && Number.isFinite(ww)) m.met.ww = Math.round(ww);
          if (needsPhase(m)) {
            m.met.t2m = h.temperature_2m?.[ti] ?? null;
            m.met.rh2m = h.relative_humidity_2m?.[ti] ?? null;
          }
        }
        // Höhe über Grund der Marke; fehlt height_agl_m, aus Höhe über NN minus Modellgelände am
        // Gitterpunkt (`elevation` der Antwort, wie windfield.js).
        if (!Number.isFinite(m.heightAglM) && Number.isFinite(m.z) && Number.isFinite(d.elevation)) {
          m.heightAglM = m.z - d.elevation;
        }
        const z = m.heightAglM;
        const column = (name, f = 1) => levels
          .map((l) => [atTime(h[`height_agl_level${l}`], times, t), atTime(h[`${name}_level${l}`], times, t) * f])
          .filter(([hh, v]) => Number.isFinite(hh) && Number.isFinite(v));
        let did = false;
        if (m.met && !Number.isFinite(m.met.clc) && Number.isFinite(z)) {
          const clc = atHeight(column("cloud_cover"), z);
          if (Number.isFinite(clc)) { m.met.clc = Math.max(0, Math.min(100, clc)); did = true; }
        }
        if (needsW(m, wPrefix) && Number.isFinite(z)) {
          const f = unitFactor(d.hourly_units?.[`${wPrefix}_level${levels[0]}`]);
          const w = atHeight(column(wPrefix, f), z);
          if (Number.isFinite(w)) { m.w = w; did = true; }
        }
        const unit = (name) => d.hourly_units?.[`${name}_level${levels[0]}`];
        if (needsWind(m) && Number.isFinite(z)) {
          const f = unitFactor(unit("wind_u_component"));
          const u = atHeight(column("wind_u_component", f), z);
          const v = atHeight(column("wind_v_component", f), z);
          if (Number.isFinite(u) && Number.isFinite(v)) { m.u = u; m.v = v; did = true; }
        }
        if (needsThermo(m) && Number.isFinite(z)) {
          const tC = atHeight(column("temperature"), z);
          // Druck logarithmisch in der Höhe (wie windfield.js)
          const lnP = atHeight(column("pressure").filter(([, p]) => p > 0).map(([hh, p]) => [hh, Math.log(p)]), z);
          const pHpa = Number.isFinite(lnP) ? Math.exp(lnP) : NaN;
          const qF = unit("specific_humidity") === "g/kg" ? 1e-3 : 1;
          const q = atHeight(column("specific_humidity", qF), z);
          if (Number.isFinite(tC)) m.met.t = tC;
          if (Number.isFinite(pHpa)) m.met.p = pHpa;
          if (Number.isFinite(tC) && Number.isFinite(pHpa) && Number.isFinite(q)) {
            m.met.td = dewpointC(q, pHpa, tC, null);
            m.met.rh = relativeHumidityPct(q, pHpa, tC);
          }
          did = did || Number.isFinite(tC);
        }
        if (did || Number.isFinite(m.met?.ww)) filled++;
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, worker));
  return filled;
}
