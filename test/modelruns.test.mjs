// Tests für Einzelläufe: Laufliste (modelruns.js), WindField mit `run` und
// die Vorlaufzeit-Reihe des Hindcasts. Ohne Netz (fetchImpl gemockt).
import { listRuns, fmtRun, runParam } from "../src/modelruns.js";
import { WindField } from "../src/windfield.js";
import { leadSeries } from "../src/diagnose/track.js";

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!cond) failures++;
}
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status });
const T0 = Date.UTC(2026, 11, 19, 0) / 1000;

check("fmtRun", fmtRun(T0 + 6 * 3600) === "19.12. 06 UTC", fmtRun(T0 + 6 * 3600));
check("runParam", runParam(T0) === "2026-12-19T00:00");

// Server mit den Läufen 00, 03 (nur 30 h) und 06 UTC
const horizon = { 0: 120, 3: 30, 6: 120 };
let calls = [];
const server = async (url) => {
  const q = new URL(url).searchParams;
  calls.push(q);
  if (!q.has("run") || q.has("start_date")) return json({ error: true, reason: "start_date must not be set" }, 400);
  const sec = Date.parse(`${q.get("run")}Z`) / 1000;
  const h = horizon[(sec - T0) / 3600];
  if (h == null) return json({ error: true, reason: "The requested model run is not available." }, 400);
  const n = +q.get("forecast_hours");
  const hourly = { time: Array.from({ length: n }, (_, i) => sec + i * 3600) };
  for (const v of q.get("hourly").split(",")) {
    const l = +v.match(/level(\d+)/)[1];
    hourly[v] = hourly.time.map((_, i) => (v.startsWith("height") ? (75 - l) * 100
      : i > h ? null : v.startsWith("wind_u") ? 36 : 0));
  }
  const one = { elevation: 0, hourly, hourly_units: {} };
  const k = q.get("latitude").split(",").length;
  return json(k > 1 ? Array(k).fill(one) : one);
};

const runs = await listRuns("icon_eu", { beforeSec: T0 + 13 * 3600, fetchImpl: server });
check("Laufliste: drei Läufe, neuester zuerst", runs.map((r) => (r.sec - T0) / 3600).join() === "6,3,0");
check("Laufliste: echte Reichweite", runs.map((r) => (r.endSec - r.sec) / 3600).join() === "120,30,120");
check("Laufliste: Suche endet nach leerem Block", calls.length === 16, `${calls.length} Anfragen`);

let err = null;
try {
  await listRuns("icon_d2", { beforeSec: T0, fetchImpl: async () => json({ error: true, reason: "kaputt" }, 500) });
} catch (e) { err = e; }
check("Laufliste: Serverfehler heißt nicht „kein Lauf“", /kaputt/.test(err?.message));

// WindField nur mit den Daten des Laufs
calls = [];
const run = runs[1];
const wf = new WindField("icon_eu", { fetchImpl: server, run });
await wf.init(50, 10, 500, (run.sec + 20 * 3600) * 1000, (run.sec + 60 * 3600) * 1000);
const tgt = { type: "height", mode: "agl", value: 500 };
const at = (h) => wf.windAt(50.01, 10.01, tgt, (run.sec + h * 3600) * 1000);
const w = await at(30);
check("WindField: Wind am letzten Termin des Laufs", Math.abs(w.u - 10) < 1e-6, w.error);
check("WindField: danach sauberes Ende statt null-Werten", /Ende des Datenzeitraums/.test((await at(30.5)).error));
check("WindField: vor dem Lauf keine Daten", !!(await at(-1)).error);
check("WindField: run + forecast_hours bis Laufende",
  calls.every((q) => q.get("run") === "2026-12-19T03:00" && q.get("forecast_hours") === "31"));

const lead = leadSeries([
  { model: "icon_d2", runSec: T0, status: "ok", stats: { endSep: 9, meanSep: 5 } },
  { model: "icon_d2", runSec: T0 + 3 * 3600, status: "ok", stats: { endSep: 4, meanSep: 2 } },
  { model: "icon_d2", runSec: T0 - 3600, status: "stopped", stats: { endSep: 1, meanSep: 1 } },
  { model: undefined, runSec: undefined, status: "ok", stats: {} },
], (T0 + 9 * 3600) * 1000);
check("Vorlaufzeit: sortiert, ohne Abbrüche und ohne Nicht-Läufe",
  lead.size === 1 && JSON.stringify(lead.get("icon_d2").map((p) => [p.leadH, p.end])) === "[[6,4],[9,9]]");

console.log(failures ? `\n${failures} FEHLER` : "\nAlle Tests bestanden.");
process.exit(failures ? 1 : 0);
