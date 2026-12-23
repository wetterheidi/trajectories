// S3-Druckflächen (ECMWF, GFS) ohne Netz: S3WindField mit synthetischer
// Quelle, deren Felder analytisch bekannt sind, und der Dateizugriff mit
// gemocktem fetch.
import { S3WindField } from "../src/s3field.js";
import { S3Source } from "../src/s3source.js";
import { computeTrajectory } from "../src/integrator.js";
import { MODELS } from "../src/config.js";

let failures = 0;
function check(name, cond, detail) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!cond) failures++;
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const T0 = Date.UTC(2026, 11, 23, 6) / 1000;
const LEN = 104;
// Atmosphäre: Höhe der Fläche p = 8000 ln(1013/p) m, steigt 10 m/h; Boden bei
// `ground`; u = z/100 m/s, v = Breite/10; T = 15 − 6,5 K/km; w = z/1e5.
let ground = 500, reads = [];
const rise = (tSec) => (10 * (tSec - T0)) / 3600;
const zOf = (p, tSec) => 8000 * Math.log(1013 / p) + rise(tSec);
const value = (v, step, tSec, lat) => {
  const pl = v.match(/^(.*)_(\d+)hPa$/), agl = v.match(/_(\d+)m$/);
  const z = pl ? zOf(+pl[2], tSec) : ground + (agl ? +agl[1] : 2);
  if (v.startsWith("geopotential")) return z;
  // unter dem Boden Unsinn liefern: darf nie in ein Ergebnis eingehen
  if (pl && z < ground) return 9999;
  if (v.startsWith("wind_u")) return z / 100;
  if (v.startsWith("wind_v")) return lat / 10;
  if (v.startsWith("temperature")) return 15 - 0.0065 * z;
  if (v.startsWith("vertical")) return z / 1e5;
  return 50; // Feuchte, Bewölkung
};
const sourceFor = (model, until = Infinity) => ({
  async read(path, ranges, name) {
    reads.push(name ? `${path}/${name}/` : path);
    if (name) { // Datei je Termin
      const [, valid] = path.match(/Z\/(.*)\.om$/);
      const tSec = Date.parse(valid.replace(/(\d\d)$/, ":$1Z")) / 1000;
      const [[y0, y1], [x0, x1]] = ranges;
      const row = (y) => new Array(x1 - x0).fill(tSec > until ? NaN : value(name, 0, tSec, model.region.lat0 + y * model.grid));
      return Float32Array.from(Array.from({ length: y1 - y0 }, (_, i) => row(y0 + i)).flat());
    }
    const [, ds, v, file] = path.split("/");
    const [[y0, y1], [x0, x1]] = ranges;
    if (v === "static") return new Float32Array((y1 - y0) * (x1 - x0)).fill(ground);
    const other = model.near.find((n) => n.ds?.name === ds)?.ds;
    const latOf = (y) => (other ? other.lat0 + y * other.dLat : (model.region?.lat0 ?? -90) + y * model.grid);
    const c0 = +file.match(/(\d+)/)[1] * LEN;
    const out = new Float32Array((y1 - y0) * (x1 - x0) * LEN);
    let i = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (let k = 0; k < LEN; k++) {
      const t = (c0 + k) * model.stepSec;
      out[i++] = t > until ? NaN : value(v, k, t, latOf(y));
    }
    return out;
  },
});
const metaImpl = async () => ({ chunk_time_length: LEN, last_run_initialisation_time: T0 });
async function field(key, vmotion, { met = false, until } = {}) {
  const wf = new S3WindField(key, { source: sourceFor(MODELS[key], until), metaImpl });
  await wf.init(48.1, 11.6, 3000, T0 * 1000, (T0 + 86400) * 1000, vmotion, met);
  return wf;
}

const t = (T0 + 1.5 * 3600) * 1000; // zwischen den Terminen
for (const key of ["ecmwf_ifs025", "gfs025", "arome_france"]) {
  const hasW = MODELS[key].w;
  const wf = await field(key, "height");
  for (const [mode, h, z] of [["amsl", 2000, 2000], ["agl", 2000, 2500], ["agl", 50, 550], ["agl", 300, 800]]) {
    const r = await wf.windAt(48.1, 11.6, { type: "height", mode, value: h }, t);
    check(`${key}: Wind in ${h} m ${mode}`, near(r.u, z / 100, 0.02) && near(r.v, 4.81, 0.02) && near(r.zAmsl, z, 1),
      `u=${r.u?.toFixed(3)} z=${r.zAmsl?.toFixed(0)} ${r.error ?? ""}`);
  }
  const low = await wf.windAt(48.1, 11.6, { type: "height", mode: "agl", value: 2 }, t);
  check(`${key}: unter 10 m gilt der 10-m-Wind`, near(low.u, 5.1, 0.01));
  const under = await wf.windAt(48.1, 11.6, { type: "height", mode: "amsl", value: 400 }, t);
  check(`${key}: unter Gelände bricht ab`, /Gelände/.test(under.error ?? ""), under.error);

  const all = await field(key, ["pressure", "theta", ...(hasW ? ["z3d"] : [])], { met: true });
  const d = await all.diagnoseAt(48.1, 11.6, 3000, "amsl", t);
  const pTrue = 1013 * Math.exp(-(3000 - 15) / 8000), TK = 288.15 - 19.5;
  check(`${key}: Druck und θ in 3000 m`, near(d.p, pTrue, 0.5) && near(d.theta, TK * (1000 / pTrue) ** 0.2854, 0.5),
    `${d.p?.toFixed(1)} hPa, ${d.theta?.toFixed(1)} K`);
  for (const target of [{ type: "pressure", value: d.p }, { type: "theta", value: d.theta }, ...(hasW ? [{ type: "z3d", value: 3000 }] : [])]) {
    const r = await all.windAt(48.1, 11.6, target, t);
    check(`${key}: ${target.type} trifft 3000 m`, near(r.zAmsl, 3000, 30) && near(r.u, 30, 0.3) && (hasW ? near(r.w, 0.03, 0.001) : r.w === undefined),
      `z=${r.zAmsl?.toFixed(0)} ${r.error ?? ""}`);
  }
  const { met } = await all.windAt(48.1, 11.6, { type: "height", mode: "amsl", value: 3000 }, t);
  check(`${key}: Zusatzparameter`, near(met.t, -4.5, 0.1) && near(met.rh, 50, 1) && met.td < met.t && met.ww === null &&
    (MODELS[key].cloud ? near(met.clc, 50, 0.1) : met.clc === null), JSON.stringify(met));
  const pGround = await all.windAt(48.1, 11.6, { type: "pressure", value: 990 }, t);
  check(`${key}: Druckfläche im Gelände`, /schneidet/.test(pGround.error ?? ""), pGround.error);
}

// Hohes Gelände: tiefe Flächen liegen unter dem Boden
ground = 2600;
const alps = await field("ecmwf_ifs025", "height");
const a = await alps.windAt(47, 11, { type: "height", mode: "amsl", value: 2900 }, t);
check("Hochgebirge: keine unterirdische Fläche benutzt", near(a.u, 29, 0.05), `u=${a.u} ${a.error ?? ""}`);
ground = 500;

// Sparsam: für 3000 m nur die einschließenden Flächen
reads = [];
await (await field("gfs025", "height")).windAt(48.1, 11.6, { type: "height", mode: "amsl", value: 3000 }, t);
const levels = new Set(reads.map((r) => r.match(/(\d+)hPa/)?.[1]).filter(Boolean));
check("GFS lädt für 3000 m höchstens 4 Flächen und nichts Bodennahes", levels.size <= 4 && !reads.some((r) => /_\d+m\//.test(r)),
  [...levels].join(","));

reads = [];
await (await field("arome_france", "height")).windAt(48.1, 11.6, { type: "height", mode: "agl", value: 210 }, t);
const nearRead = new Set(reads.map((r) => r.match(/_(\d+)m\//)?.[1]).filter(Boolean));
check("AROME lädt für 210 m AGL nur die oberste bodennahe Schicht", [...nearRead].join() === "200", [...nearRead].join());

// AROME: Gebietsrand, kein w
const ar = await field("arome_france", "height");
const h1 = { type: "height", mode: "amsl", value: 3000 };
check("AROME: außerhalb des Gebiets", /Rand/.test((await ar.windAt(48, 17, h1, t)).error ?? ""));
check("AROME: Gebietsecke Südwest lesbar", near((await ar.windAt(37.51, -11.99, h1, t)).u, 30, 0.05));
check("AROME: 3D wird abgelehnt", /kein w/.test(await field("arome_france", "z3d").then(() => "", (x) => x.message)));

// Zeitgrenzen und Datenlücken
const e = await field("ecmwf_ifs025", "height", { until: T0 + 6 * 3600 });
const g3 = { type: "height", mode: "amsl", value: 3000 };
check("Datenlücke meldet Fehler statt NaN", /Keine Modelldaten/.test((await e.windAt(48, 11, g3, (T0 + 9 * 3600) * 1000)).error ?? ""));
check("Ende des Vorhersagezeitraums", /Ende/.test((await e.windAt(48, 11, g3, (T0 + 145 * 3600) * 1000)).error ?? ""));

const arGap = await field("arome_france", "height", { until: T0 });
check("AROME: leerer Gitterrand meldet Gebietsrand", /Rand des Modellgebiets/.test((await arGap.windAt(48, 14.5, g3, t)).error ?? ""));

// AROME: jeder Termin aus dem jüngsten Lauf, der ihn enthält
const files = [], gone = new Set();
ar.source.file = async (p) => { files.push(p); if (gone.has(p)) throw Object.assign(new Error("404"), { status: 404 }); };
ar.stepFiles.clear();
const sp = "data_spatial/meteofrance_arome_france0025/2026/12/";
check("AROME: künftiger Termin aus dem letzten Lauf", await ar.stepFile(T0 / 3600 + 20) === `${sp}23/0600Z/2026-12-24T0200.om`);
check("AROME: vergangener Termin aus dem damaligen Lauf", await ar.stepFile(T0 / 3600 - 5) === `${sp}23/0000Z/2026-12-23T0100.om`);
gone.add(`${sp}22/2100Z/2026-12-22T2200.om`);
check("AROME: fehlender Lauf -> der davor", await ar.stepFile(T0 / 3600 - 8) === `${sp}22/1800Z/2026-12-22T2200.om`);

// Datumsgrenze und mehrere Höhen gleichzeitig auf einem Windfeld
const wf = await field("ecmwf_ifs025", "height");
const run = (value, lon0 = 11.6) => computeTrajectory({ windAt: wf.windAt.bind(wf), lat0: 48, lon0,
  target: { type: "height", mode: "amsl", value }, t0Ms: T0 * 1000, durationHours: 24, gridMeters: 25000 });
const [r1, r2, r3] = await Promise.all([run(1500), run(5000), run(3000, 175)]);
const ok = (r, u) => r.status === "ok" && r.markers.every((m) => near(m.u, u, 0.02));
check("Parallele Höhen stören sich nicht", ok(r1, 15) && ok(r2, 50), `${r1.markers[5]?.u} ${r2.markers[5]?.u}`);
check("Trajektorie über die Datumsgrenze", ok(r3, 30) && r3.points.at(-1).lon < 0, r3.points.at(-1).lon.toFixed(1));

// Abruf: Fehler werden auf dem nächsten Host wiederholt und nicht gemerkt
const hosts = [];
let fail = 2;
const src = new S3Source({ fetchImpl: async (u) => {
  hosts.push(new URL(u).host);
  if (fail-- > 0) return new Response(null, { status: 503 });
  return new Response(null, { status: 404 });
} });
let err = null;
await src.read("data/x/y/chunk_1.om", [[0, 1]]).catch((x) => { err = x; });
check("503 wird wiederholt, 404 nicht", hosts.length === 3 && /404/.test(err?.message ?? ""), `${hosts.length} Versuche`);
check("Wiederholung nimmt einen anderen Host", new Set(hosts).size === 3);
check("Fehlschlag bleibt nicht im Zwischenspeicher", src.blocks.size === 0 && src.files.size === 0);

console.log(failures ? `\n${failures} Fehler` : "\nAlle Tests bestanden");
process.exit(failures ? 1 : 0);
