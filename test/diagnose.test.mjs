// Tests für den Hindcast (diagnose/): Rechnen entlang eines Höhen-Zeit-
// Profils (computeAlongProfile) und die reinen Track-Helfer.
import { computeAlongProfile } from "../src/integrator.js";
import {
  detectFlight, diagStats, obsVel, dist, angleDiff, looksLikePressureAltitude, pressureAtPressureAltitude,
  heightsFromPressureAltitude,
} from "../src/diagnose/track.js";
import { PressureField, probePressureModel } from "../src/diagnose/pressurefield.js";
import { S3Columns, surfacePressure } from "../src/diagnose/s3columns.js";
import {
  buildHindcastGeoJSON, buildHindcastGPX, buildHindcastKML, parseHindcastGeoJSON, isHindcastGeoJSON,
} from "../src/diagnose/export.js";

const R = 6371000;
const DEG = 180 / Math.PI;
let failures = 0;

function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!cond) failures++;
}

const eastMeters = (lon, lat) => (lon / DEG) * R * Math.cos(lat / DEG);

/** Profil: n+1 Punkte im Abstand dtSec, Höhe nach zOf(t in s). */
function profile(n, dtSec, zOf = () => 1000) {
  return Array.from({ length: n + 1 }, (_, i) => ({ tMs: i * dtSec * 1000, z: zOf(i * dtSec) }));
}

// --- 1: homogener Westwind 10 m/s, 600 s -> 6 km Ost --------------------------
{
  const r = await computeAlongProfile({
    windAt: async () => ({ u: 10, v: 0 }), lat0: 0, lon0: 0, profile: profile(200, 3),
  });
  const d = eastMeters(r.points.at(-1).lon, 0);
  check("Homogen: 6 km nach Osten", Math.abs(d - 6000) < 1, `d=${d.toFixed(2)} m`);
  check("Homogen: ein Punkt je Profilpunkt", r.points.length === 201, `n=${r.points.length}`);
  check("Homogen: Status ok", r.status === "ok");
}

// --- 2: Wind wächst mit der Höhe, Ballon steigt 1 m/s ------------------------
// u = z/100, z = t  ->  x = ∫ t/100 dt über 0..1000 s = 5000 m. Die Höhe muss
// also zu jedem Zeitpunkt die des Profils sein, nicht die Starthöhe.
{
  const r = await computeAlongProfile({
    windAt: async (lat, lon, z) => ({ u: z / 100, v: 0 }),
    lat0: 0, lon0: 0, profile: profile(250, 4, (t) => t),
  });
  const d = eastMeters(r.points.at(-1).lon, 0);
  check("Höhenprofil: 5000 m (Wind folgt GPS-Höhe)", Math.abs(d - 5000) < 1, `d=${d.toFixed(2)} m`);
  check("Höhenprofil: z der Punkte = Profil", r.points.at(-1).z === 1000);
}

// --- 3: lange Lücke wird unterteilt (zeitabhängiger Wind) --------------------
// v = 10·sin(πt/600), ein einziger 600-s-Profilschritt. Exakt: ∫ = 12000/π m
// ≈ 3819,7 m. Ein ungeteilter Heun-Schritt sähe nur v(0)=v(600)=0 und
// bliebe stehen -- unterteilt (maxStepSec) muss er das Integral treffen.
{
  const windAt = async (lat, lon, z, tMs) => ({ u: 0, v: 10 * Math.sin((Math.PI * tMs) / 600e3) });
  const prof = [{ tMs: 0, z: 0 }, { tMs: 600e3, z: 0 }];
  const coarse = await computeAlongProfile({ windAt, lat0: 0, lon0: 0, profile: prof, maxStepSec: 1e9 });
  const fine = await computeAlongProfile({ windAt, lat0: 0, lon0: 0, profile: prof });
  const exact = 12000 / Math.PI;
  const dC = coarse.points.at(-1).lat / DEG * R, dF = fine.points.at(-1).lat / DEG * R;
  check("Lücke unterteilt: fein ≈ exakt (< 0,5 %)", Math.abs(dF - exact) < 0.005 * exact, `fein=${dF.toFixed(1)} m, exakt=${exact.toFixed(1)} m`);
  check("Lücke ungeteilt wäre falsch", Math.abs(dC - exact) > 1000, `grob=${dC.toFixed(1)} m`);
}

// --- 4: Abbruch bei Fehler, Punkte bis dahin ---------------------------------
{
  const r = await computeAlongProfile({
    windAt: async (lat, lon, z, tMs) => (tMs > 30e3 ? { error: "Rand des Modellgebiets erreicht" } : { u: 5, v: 0 }),
    lat0: 0, lon0: 0, profile: profile(20, 3),
  });
  check("Abbruch: Status stopped", r.status === "stopped" && /Rand/.test(r.reason), r.reason);
  check("Abbruch: Punkte bis 30 s", r.points.at(-1).tMs === 30e3, `t=${r.points.at(-1).tMs}`);
}

// --- 5: Doppelte Zeitstempel überspringen, Fortschritt bis 1 ------------------
{
  let last = 0;
  const r = await computeAlongProfile({
    windAt: async () => ({ u: 1, v: 0 }), lat0: 0, lon0: 0,
    profile: [{ tMs: 0, z: 0 }, { tMs: 0, z: 0 }, { tMs: 10e3, z: 0 }],
    onProgress: (f) => { last = f; },
  });
  check("Gleiche Zeit: Punkt bleibt stehen", r.points[1].lon === 0 && r.points.length === 3);
  check("Fortschritt endet bei 1", last === 1);
}

// --- Track-Helfer -------------------------------------------------------------
{
  // Am Boden 10 Punkte, dann Steigen, Fahrt nach Osten, Landung, Stehen.
  const pts = [];
  let t = 0;
  for (let i = 0; i < 10; i++) pts.push({ tMs: (t += 10e3), lat: 48, lon: 11, z: 600 });
  for (let i = 1; i <= 50; i++) pts.push({ tMs: (t += 10e3), lat: 48, lon: 11 + i * 0.001, z: 600 + Math.min(i, 25) * 40 });
  for (let i = 0; i < 10; i++) pts.push({ tMs: (t += 10e3), lat: 48, lon: 11.05, z: 610 });
  const [i0, i1] = detectFlight(pts);
  check("Start erkannt (letzter Bodenpunkt)", i0 === 9, `i0=${i0}`);
  check("Landung erkannt (vor dem Stehen)", i1 >= 59 && i1 <= 61, `i1=${i1}`);

  const ov = obsVel(pts, 30);
  check("Beobachtete Fahrt nach Osten", ov && Math.abs(ov.dir - 90) < 1, `dir=${ov?.dir.toFixed(1)}`);

  const gps = pts.slice(i0, i1 + 1);
  const same = diagStats(gps, gps);
  check("Kennzahlen: identische Spur -> 0 Ablage", same.endSep === 0 && same.maxSep === 0);
  const shifted = gps.map((p) => ({ ...p, lat: p.lat + 0.001 }));
  const s = diagStats(gps, shifted);
  const expect = dist(48, 11, 48.001, 11);
  check("Kennzahlen: konstante Ablage", Math.abs(s.meanSep - expect) < 1 && Math.abs(s.endSep - expect) < 1,
    `mean=${s.meanSep.toFixed(1)} m`);
  const w = diagStats(gps, gps, gps.map(() => ({ spd: 10, dir: 90 })), gps.map(() => ({ spd: 12, dir: 100 })));
  check("Kennzahlen: Bias +2 m/s, Richtung 10°", Math.abs(w.biasSpd - 2) < 1e-9 && Math.abs(w.meanAbsDir - 10) < 1e-9);
  check("Winkeldifferenz über 0°", angleDiff(5, 355) === 10 && angleDiff(355, 5) === -10);
}

// --- Druckflächen-Vergleich (PressureField) mit nachgebauter Open-Meteo-API ---
// Boden 500 m, Bodendruck 955 hPa; Druckflächen auf Standardhöhe, Wind aus
// West, Betrag steigt mit der Höhe. Flächen unter dem Boden (p >= 955) tragen
// absichtlich Unsinn (99 m/s) -- sie müssen verworfen werden.
{
  const t0 = Date.parse("2026-12-12T00:00:00Z") / 1000;
  const times = Array.from({ length: 48 }, (_, i) => t0 + 3600 * i);
  const std = (p) => 44330.8 * (1 - (p / 1013.25) ** 0.190263);
  let calls = 0, points = 0;
  const fake = async (url) => {
    calls++;
    const q = new URL(url).searchParams;
    const lats = q.get("latitude").split(","), vars = q.get("hourly").split(",");
    points += lats.length;
    const one = () => {
      const h = { time: times };
      for (const v of vars) {
        const p = +(v.match(/_(\d+)hPa$/)?.[1] || 0);
        const val = v === "surface_pressure" ? 955
          : v.startsWith("geopotential_height") ? std(p)
            : v.startsWith("wind_direction") ? 270
              : v === "wind_speed_10m" ? 2
                : p >= 955 ? 99 : 2 + (std(p) - 500) / 100;
        h[v] = times.map(() => val);
      }
      return { elevation: 500, hourly: h };
    };
    const body = lats.length > 1 ? lats.map(one) : one();
    return { ok: true, status: 200, json: async () => body };
  };
  const pf = new PressureField("icon_d2", { fetchImpl: fake });
  pf.init(2000, t0 * 1000, (t0 + 7200) * 1000);
  const at = (z) => pf.windAt(48.1, 11.5, z, (t0 + 1800) * 1000);
  const below = await at(300), z10 = await at(510), mid = await at(700);
  check("Druckfl.: unter Gelände -> 10-m-Wind, als below markiert", below.u === 2 && below.below === true);
  check("Druckfl.: Westwind -> u > 0, v = 0", z10.u > 0 && Math.abs(z10.v) < 1e-9);
  // 700 m liegt zwischen 950 hPa (~540 m, 2,4 m/s) und 925 hPa (~762 m, 4,62 m/s);
  // 975/1000 hPa liegen unter dem Boden und dürfen nicht mitspielen.
  check("Druckfl.: linear zwischen den Flächen über Grund", Math.abs(mid.u - 4) < 1e-6, `u=${mid.u.toFixed(4)}`);
  check("Druckfl.: über der obersten Fläche -> Fehler", !!(await at(9000)).error);
  // Druckfläche statt Höhe: Geopotenzial = Standardhöhe, also muss die
  // Druckfläche zur Druckhöhe 700 m praktisch denselben Wind liefern wie 700 m.
  const atP = (zPa) => pf.windAt(48.1, 11.5, 0, (t0 + 1800) * 1000, pressureAtPressureAltitude(zPa));
  const pMid = await atP(700), pBelow = await atP(200);
  check("Druckfl.: Druckhöhe 700 m ≈ Höhe 700 m", Math.abs(pMid.u - mid.u) < 0.02 && pMid.below === false,
    `u=${pMid.u.toFixed(4)} statt ${mid.u.toFixed(4)}`);
  check("Druckfl.: Druckfläche unter dem Boden -> 10-m-Wind, below", pBelow.u === 2 && pBelow.below === true);
  check("Druckfl.: Druckfläche über der obersten -> Fehler", !!(await atP(9000)).error);

  calls = 0; points = 0;
  const pf2 = new PressureField("icon_d2", { fetchImpl: fake });
  const gps = Array.from({ length: 361 }, (_, i) => ({ lat: 48.1, lon: 11.5, z: 800 + 3 * i, tMs: (t0 + 3600 + i * 10) * 1000 }));
  pf2.init(2000, gps[0].tMs, gps.at(-1).tMs);
  await pf2.prefetch(gps);
  const r = await computeAlongProfile({
    windAt: (a, b, z, t) => pf2.windAt(a, b, z, t), lat0: 48.1, lon0: 11.5, profile: gps,
  });
  check("Druckfl.: Spur läuft durch (Nachladen außerhalb des Korridors)", r.status === "ok" && r.points.at(-1).lon > 11.9);
  check("Druckfl.: kein Gitterpunkt doppelt geladen", points === pf2.points.size, `${points} geladen, ${pf2.points.size} verschieden`);
}

// --- Dasselbe aus S3-Dateien (s3columns.js), neue und alte Bauart ------------
// Boden 500 m (DEM) bzw. 700 m (Modell), Druck auf NN 1013 hPa, Wind wie oben.
{
  const t0 = Date.parse("2026-12-12T00:00:00Z") / 1000, LEN = 104;
  const std = (p) => 44330.8 * (1 - (p / 1013.25) ** 0.190263);
  const ps = surfacePressure(1013, 10 + 0.0065 * 200, 500);
  check("S3-Säule: Bodendruck in 500 m plausibel", ps > 950 && ps < 956, `${ps.toFixed(1)} hPa`);
  for (const old of [false, true]) {
    const reads = [];
    const source = {
      async file(path) {
        const dims = /dem90/.test(path) ? [1200, 432000] : old ? [721 * 1440, LEN] : [721, 1440, LEN];
        if (/_600hPa/.test(path)) throw Object.assign(new Error("fehlt"), { status: 404 });
        return { getDimensions: () => dims };
      },
      async read(path, ranges) {
        reads.push(path);
        const n = ranges.reduce((a, [x, y]) => a * (y - x), 1), v = path.split("/")[2], p = +(v.match(/_(\d+)hPa/)?.[1] || 0);
        if (/HSURF/.test(path)) return new Float32Array(n).fill(700);
        if (/dem90/.test(path)) return new Float32Array(n).fill(500);
        const at = v === "pressure_msl" ? 1013 : v === "temperature_2m" ? 10 : v.startsWith("geopotential") ? std(p)
          : v.startsWith("wind_v") ? 0 : v === "wind_u_component_10m" ? 2 : p >= ps ? 99 : 2 + (std(p) - 500) / 100;
        // Zeitlicher Gang nur im 10-m-Wind: +1 m/s je Termin seit t0.
        const c0 = +path.match(/chunk_(\d+)/)[1] * LEN;
        return Float32Array.from({ length: n }, (_, i) => (v === "wind_u_component_10m" ? 2 + (c0 + (i % LEN)) - t0 / 10800 : at));
      },
    };
    const s3Opts = { source, metaImpl: async () => ({ chunk_time_length: LEN }) };
    const name = `S3-Säule (${old ? "alte" : "neue"} Bauart)`;
    const pf = new PressureField("ecmwf_ifs025", { s3Opts, fetchImpl: () => { throw new Error("API benutzt"); } });
    pf.init(2500, t0 * 1000, (t0 + 7200) * 1000);
    const low = await pf.windAt(48.1, 11.5, 505, (t0 + 5400) * 1000);
    check(`${name}: 10-m-Wind auf DEM-Höhe, linear im 3-h-Schritt`, Math.abs(low.u - 2.5) < 1e-4 && !low.below, `u=${low.u}`);
    const mid = await pf.windAt(48.1, 11.5, 2000, t0 * 1000);
    check(`${name}: zwischen 850 und 700 hPa`, Math.abs(mid.u - 17) < 1e-3, `u=${mid.u?.toFixed(3)}`);
    check(`${name}: fehlende Fläche wird übersprungen`, !reads.some((r) => /_600hPa/.test(r)) && pf.levels.includes(600));
    const a = { lat: 48.1, lon: 11.5, tMs: t0 * 1000 }, b = { ...a, tMs: (t0 + 7200) * 1000 };
    check(`${name}: Verfügbarkeit`, (await probePressureModel("ecmwf_ifs025", a, b, { s3Opts })).ok);
    const arome = await probePressureModel("meteofrance_arome_france", { ...a, lon: 20 }, { ...b, lon: 20 }, { s3Opts });
    check(`${name}: außerhalb des AROME-Gitters`, !arome.ok && /keine Daten/.test(arome.note));
  }
  const run = new PressureField("ecmwf_ifs025", { run: t0 * 1000 });
  check("S3-Säule: Einzelläufe weiter über die API", run.s3 === null && S3Columns !== undefined);
}

// --- Druckhöhe (ADS-B) erkennen ----------------------------------------------
{
  check("ISA: 1013,25 hPa auf 0 m, ~700 hPa auf 3012 m",
    Math.abs(pressureAtPressureAltitude(0) - 1013.25) < 1e-9 && Math.abs(pressureAtPressureAltitude(3012) - 700) < 0.2,
    `${pressureAtPressureAltitude(3012).toFixed(2)} hPa`);
  // Steigen/Sinken in 25-ft-Stufen wie im ADS-B-Track, auf 0,1 m bzw. 1 m gerundet.
  let ft = 2900, seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const steps = Array.from({ length: 300 }, () => (ft += 25 * Math.round(4 * rnd() - 1.5)));
  const pts = (round) => steps.map((f) => ({ z: round(f * 0.3048) }));
  check("ADS-B erkannt (0,1 m gerundet)", looksLikePressureAltitude(pts((x) => Math.round(x * 10) / 10)));
  check("ADS-B erkannt (1 m gerundet)", looksLikePressureAltitude(pts(Math.round)));
  let z = 900;
  const gpsZ = Array.from({ length: 300 }, () => ({ z: Math.round((z += 6 * rnd() - 2.5) * 10) / 10 }));
  check("GPS-Höhen nicht als Druckhöhe erkannt", !looksLikePressureAltitude(gpsZ));

  // Druckhöhe -> Höhe über NN am GRAMET-Gitter: Atmosphäre, deren Druckflächen
  // in Spalte 0 um 100 m, in Spalte 1 um 200 m über der Standardhöhe liegen.
  const agl = [10, 200, 500, 1000, 2000, 4000], elev = [500, 800], off = [100, 200], nk = agl.length;
  const zg = [], pg = [];
  for (const c of [0, 1]) for (const h of agl) { zg.push(h); pg.push(100 * pressureAtPressureAltitude(elev[c] + h - off[c])); }
  const grid = { nk, pos: [0, 600], elevation: elev, z: zg, p: pg };
  const hz = heightsFromPressureAltitude(grid, [0, 300, 600, 900], [1500, 1500, 1500, 1500]);
  check("Druckhöhe -> NN: Versatz je Spalte, dazwischen linear, am Ende geklemmt",
    [1600, 1650, 1700, 1700].every((w, i) => Math.abs(hz[i] - w) < 8), hz.map((h) => h.toFixed(0)).join("/"));
  const low = heightsFromPressureAltitude(grid, [0], [380])[0];
  check("Druckhöhe -> NN: unter dem untersten Level fortgesetzt", Math.abs(low - 480) < 3, low.toFixed(1));
  check("GPS-Höhen in ganzen Metern nicht erkannt", !looksLikePressureAltitude(gpsZ.map((p) => ({ z: Math.round(p.z) }))));
  check("Zu wenige Höhensprünge: nicht erkannt", !looksLikePressureAltitude(pts((x) => x).slice(0, 10)));
}

// --- Export: GeoJSON/GPX/KML aus einem Ergebnis ------------------------------
{
  const gps = Array.from({ length: 5 }, (_, i) => ({ lat: 48 + i * 0.01, lon: 11, z: 600 + 10 * i, tMs: Date.UTC(2026, 11, 1, 10, i) }));
  const pts = gps.slice(0, 4).map((p) => ({ ...p, lon: p.lon + 0.01 }));
  const data = {
    trackName: "Fahrt <A&B>",
    gps,
    series: [{
      key: "icon_d2", label: "ICON-D2", color: "#d55181", dash: "10 6", source: "Modellspur ICON-D2",
      points: pts, wind: gps.map((_, i) => (i === 2 ? null : { spd: 5, dir: 90 })),
      status: "abgebrochen", reason: "Datenende", belowShare: 0.1234, stats: diagStats(gps.slice(0, 4), pts),
    }],
  };
  const gj = buildHindcastGeoJSON(data);
  const [g, m, e] = gj.features;
  check("Export GeoJSON: GPS + Spur + Endpunkt", gj.features.length === 3 && g.properties.kind === "gps_track"
    && m.properties.kind === "model_track" && e.properties.kind === "model_end");
  check("Export GeoJSON: Koordinaten mit Höhe, Zeiten je Punkt",
    m.geometry.coordinates.length === 4 && m.geometry.coordinates[0][2] === 600 && m.properties.times.length === 4);
  check("Export GeoJSON: Ablage ≈ 744 m (0,01° Länge bei 48° N)",
    Math.abs(m.properties.separation_m[0] - 744) < 3, `${m.properties.separation_m[0]} m`);
  check("Export GeoJSON: Wind am GPS-Ort, Lücke als null",
    m.properties.wind_at_gps_speed_ms.length === 5 && m.properties.wind_at_gps_speed_ms[2] === null);
  check("Export GeoJSON: als JSON serialisierbar", JSON.parse(JSON.stringify(gj)).features.length === 3);
  const gpx = buildHindcastGPX(data);
  check("Export GPX: zwei Tracks, Name escaped", (gpx.match(/<trk>/g) || []).length === 2
    && gpx.includes("Fahrt &lt;A&amp;B&gt;") && !gpx.includes("<A&B>"));
  check("Export GPX: Farbe + Abbruch im Namen", gpx.includes("<gpx_style:color>d55181<") && gpx.includes("abgebrochen"));
  const kml = buildHindcastKML(data);
  check("Export KML: zwei Placemarks, KML-Farbe aabbggrr",
    (kml.match(/<Placemark>/g) || []).length === 2 && kml.includes("<color>ff8151d5</color>"));
  // Re-Import: Datei -> gleiche Daten, Kennzahlen daraus wie vorher.
  const back = parseHindcastGeoJSON(JSON.parse(JSON.stringify(buildHindcastGeoJSON({ ...data, computedAt: Date.UTC(2026, 11, 2, 8) }))));
  const sb = back.series[0];
  check("Import: Name, Rechenzeit, Punktzahlen", back.trackName === "Fahrt <A&B>" && back.computedAt === Date.UTC(2026, 11, 2, 8)
    && back.gps.length === 5 && sb.points.length === 4 && sb.wind.length === 5);
  check("Import: Spur-Metadaten", sb.key === "icon_d2" && sb.color === "#d55181" && sb.dash === "10 6"
    && sb.status === "abgebrochen" && sb.reason === "Datenende" && sb.belowShare === 0.123);
  check("Import: Wind-Lücke bleibt null, Rest erhalten", sb.wind[2] === null && sb.wind[0].spd === 5 && sb.wind[0].dir === 90);
  const st0 = diagStats(gps.slice(0, 4), pts), st1 = diagStats(back.gps.slice(0, 4), sb.points);
  check("Import: Kennzahlen wie vor dem Export (< 2 m)", Math.abs(st0.endSep - st1.endSep) < 2 && Math.abs(st0.meanSep - st1.meanSep) < 2,
    `${st0.endSep.toFixed(1)} / ${st1.endSep.toFixed(1)} m`);
  check("Import: Höhenbezug ohne Angabe = über NN", back.altRef === "amsl");
  const backQ = parseHindcastGeoJSON(JSON.parse(JSON.stringify(buildHindcastGeoJSON({ ...data, altRef: "qne" }))));
  check("Export/Import: Druckhöhe bleibt erhalten", backQ.altRef === "qne"
    && buildHindcastGeoJSON({ ...data, altRef: "qne" }).features[0].properties.altitude_reference === "pressure_altitude");
  check("Export GPX/KML: Druckhöhe im Namen", buildHindcastGPX({ ...data, altRef: "qne" }).includes("(Höhen = Druckhöhe)")
    && buildHindcastKML({ ...data, altRef: "qne" }).includes("(Höhen = Druckhöhe)") && !kml.includes("Druckhöhe"));
  check("Import: fremdes GeoJSON erkannt", !isHindcastGeoJSON({ type: "FeatureCollection", features: [{ properties: { kind: "trajectory" } }] }));
  let threw = false;
  try { parseHindcastGeoJSON({ type: "FeatureCollection", features: [gj.features[0]] }); } catch { threw = true; }
  check("Import: ohne Modellspur abgewiesen", threw);
  check("Export KML: Höhe absolut", kml.includes("<altitudeMode>absolute</altitudeMode>") && kml.includes("11.000000,48.000000,600"));
}

if (failures) {
  console.error(`\n${failures} Test(s) fehlgeschlagen`);
  process.exit(1);
}
console.log("\nAlle Diagnose-Tests bestanden.");
