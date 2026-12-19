// Einzelne Modellläufe auf dem Modelllevel-Server (`run=`, seit 2026-12-18).
//
// Ohne `run` liefert der Server die jüngsten Läufe aneinandergesetzt; mit
// `run=<Initialisierung>` genau einen Lauf. Dabei gilt (geprüft 2026-12-19):
// - nur `forecast_hours` ist erlaubt, kein start_date/start_hour; die Zeitreihe
//   beginnt immer zur Initialisierungszeit,
// - über das Laufende hinaus kommen null-Werte,
// - ein nicht vorgehaltener Lauf gibt HTTP 400 „… run is not available“.
//
// Eine Liste der vorhandenen Läufe bietet der Server nicht an. Sie wird daher
// probiert: je Initialisierungstermin eine kleine Anfrage (ein Level, ein
// Punkt), rückwärts in Blöcken, bis ein ganzer Block leer ist. Dieselbe Anfrage
// zeigt, wie weit der Lauf reicht (EU 03/09/15/21 UTC z. B. nur 30 h).

import { API_BASES, MODELS } from "./config.js";
import { fetchWithFallback } from "meteokit/apifetch";

const H = 3600;
const BATCH = 8;
const CACHE_MS = 10 * 60 * 1000;
const PROBE = { lat: 50, lon: 10 }; // liegt in allen Modellgebieten
const cache = new Map(); // `${modelKey}|${sec}` -> {at, run|null}

/** Wert des `run`-Parameters, z. B. "2026-12-19T06:00". */
export const runParam = (sec) => new Date(sec * 1000).toISOString().slice(0, 16);

/** Anzeige eines Laufs, z. B. "19.12. 06 UTC". */
export function fmtRun(sec) {
  const iso = new Date(sec * 1000).toISOString();
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}. ${iso.slice(11, 13)} UTC`;
}

async function probeRun(modelKey, sec, { fetchImpl, signal }) {
  const key = `${modelKey}|${sec}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.run;
  const m = MODELS[modelKey];
  const v = `wind_u_component_level${m.nLevels}`;
  const q = new URLSearchParams({
    latitude: String(PROBE.lat), longitude: String(PROBE.lon),
    hourly: v, models: m.apiModel, timeformat: "unixtime",
    run: runParam(sec), forecast_hours: String(m.maxRunH + 1),
  });
  const resp = await fetchWithFallback(API_BASES, `/v1/forecast?${q}`, { fetchImpl, signal, sourceKey: modelKey });
  const data = await resp.json().catch(() => null);
  let run = null;
  if (resp.ok && data && !data.error) {
    const last = (data.hourly?.[v] || []).findLastIndex((x) => x != null);
    if (last > 0) run = { sec, endSec: sec + last * H };
  } else if (!/not available/i.test(data?.reason || "")) {
    throw new Error(data?.reason || `HTTP ${resp.status}`);
  }
  cache.set(key, { at: Date.now(), run });
  return run;
}

/**
 * Vorhandene Läufe, neuester zuerst: [{sec, endSec}] (Initialisierung und
 * letzter Termin mit Daten, Epochensekunden).
 * beforeSec: jüngste interessierende Initialisierung (Default jetzt); zurück
 * geht es höchstens maxRunH, ältere Läufe reichen nicht mehr bis dorthin.
 */
export async function listRuns(modelKey, { beforeSec = Date.now() / 1000, fetchImpl, signal } = {}) {
  const { runStepH, maxRunH } = MODELS[modelKey];
  const step = runStepH * H;
  const newest = Math.floor(beforeSec / step) * step;
  const oldest = beforeSec - maxRunH * H;
  const out = [];
  for (let t = newest; t >= oldest; t -= BATCH * step) {
    const secs = Array.from({ length: BATCH }, (_, i) => t - i * step).filter((s) => s >= oldest);
    const found = (await Promise.all(secs.map((s) => probeRun(modelKey, s, { fetchImpl, signal })))).filter(Boolean);
    if (!found.length) break;
    out.push(...found);
  }
  return out;
}
