// Bodenwetter an den Zeitmarken: WW samt T/RH in 2 m (für Schneeregen) in
// beiden Rechenwegen, WindField und metfill. Ohne Netz (fetch gemockt).
import { sleetMetar } from "meteokit/precipphase";
import { WindField } from "../src/windfield.js";
import { fillMissingMet, markersMissingMet } from "../src/metfill.js";

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!cond) failures++;
}

const T0 = Date.UTC(2026, 11, 20, 0) / 1000;
// Stunde 0 Regen bei 5 °C, ab Stunde 1 Regen bei 1 °C (P(Regen) = 0,48)
const surface = {
  weather_code: (i) => 61,
  temperature_2m: (i) => (i < 1 ? 5 : 1),
  relative_humidity_2m: () => 96,
};
let calls = [];
const server = async (url) => {
  const q = new URL(url).searchParams;
  calls.push(q);
  const hourly = { time: Array.from({ length: 24 }, (_, i) => T0 + i * 3600) };
  for (const v of q.get("hourly").split(",")) {
    const l = +(v.match(/level(\d+)/)?.[1] ?? 0);
    hourly[v] = hourly.time.map((_, i) => (surface[v] ? surface[v](i)
      : v.startsWith("height") ? (75 - l) * 100
      : v.startsWith("wind") ? 36 : v.startsWith("pressure") ? 850
      : v.startsWith("temperature") ? -10 : v.startsWith("specific") ? 1 : 50));
  }
  const one = { elevation: 0, hourly, hourly_units: { specific_humidity_level74: "g/kg" } };
  const k = q.get("latitude").split(",").length;
  return new Response(JSON.stringify(k > 1 ? Array(k).fill(one) : one));
};

const wf = new WindField("icon_eu", { fetchImpl: server });
await wf.init(50, 10, 1500, T0 * 1000, (T0 + 6 * 3600) * 1000, "height", true);
const at = async (h) => (await wf.windAt(50.01, 10.01, { type: "height", mode: "agl", value: 1500 }, (T0 + h * 3600) * 1000)).met;
const rain = await at(0.4), sleet = await at(0.6);
check("WindField: 2-m-Werte der nächsten Stunde wie WW", rain.t2m === 5 && sleet.t2m === 1 && sleet.rh2m === 96);
check("WindField: T in Flughöhe bleibt getrennt", Math.abs(sleet.t + 10) < 1e-6, `${sleet.t}`);
check("Regen bleibt Regen", sleetMetar("-RA", rain.ww, rain) === "-RA");
check("Regen-Code bei 1 °C wird Schneeregen", sleetMetar("-RA", sleet.ww, sleet) === "-RASN");

globalThis.fetch = server;
const marker = (h, met) => ({ lat: 50, lon: 10, z: 1500, heightAglM: 1500, tMs: (T0 + h * 3600) * 1000, u: 1, v: 1, w: null, met });
const base = { t: -10, td: -12, rh: 85, p: 850 };
const runsOf = (...markers) => [{ r: { points: [], markers } }];

// Server ohne CLC/WW
let runs = runsOf(marker(0.6, { ...base, clc: null, ww: null }));
await fillMissingMet(runs, "icon_eu");
let met = runs[0].r.markers[0].met;
check("metfill: WW, CLC und 2-m-Werte nachgeholt", met.ww === 61 && met.clc === 50 && met.t2m === 1 && met.rh2m === 96);
check("metfill: danach nichts mehr offen", markersMissingMet(runs).length === 0);

// Server mit CLC/WW, aber ohne 2-m-Werte
runs = runsOf(marker(2, { ...base, clc: 80, ww: 71 }), marker(2, { ...base, clc: 80, ww: 3 }));
check("metfill: nur Marken mit Regen oder Schnee offen", markersMissingMet(runs).length === 1);
calls = [];
await fillMissingMet(runs, "icon_eu");
met = runs[0].r.markers[0].met;
check("metfill: gelieferte WW und CLC bleiben", met.ww === 71 && met.clc === 80 && met.t2m === 1);
check("metfill: keine Bewölkung erneut geholt", calls.every((q) => !/cloud_cover|weather_code/.test(q.get("hourly"))));

console.log(failures ? `\n${failures} Fehler` : "\nAlle Tests bestanden");
process.exit(failures ? 1 : 0);
