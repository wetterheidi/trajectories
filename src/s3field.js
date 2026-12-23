// Windfeld auf Druckflächen aus Open-Meteos S3-Bucket (ECMWF IFS, GFS) mit
// derselben Schnittstelle wie WindField. Horizontale Interpolation, Zielflächen
// (konstante Höhe, isobar, isentrop, Modell-w) und Bodenprüfung sind geerbt;
// neu sind nur Abruf und Säulenaufbau.
//
// Säule: bodennahe Schichten (10 m, 80/100 m über Modellgelände), darüber die
// Druckflächen auf ihrer geopotenziellen Höhe. Flächen unterhalb der obersten
// bodennahen Schicht zählen nicht: unter dem Modellboden sind sie extrapoliert.
// Anders als bei Modellleveln ändert sich die Höhe einer Druckfläche mit der
// Zeit, deshalb wird die Säule für jeden Zeitpunkt aufgebaut (zeitlich linear
// zwischen den Terminen, dann vertikal wie WindField).
//
// Jede Anfrage kostet ~0,2 s. Geladen werden darum nur die Flächen, die die
// Zielhöhe einschließen (Fenster wächst bei Bedarf), und das nächste Stück in
// Zugrichtung schon im Voraus.
//
// Nicht vorhanden: Wettercode (WW), beim ECMWF auch Bewölkung auf Druckflächen.

import { WindField, resolveOnTarget, theta } from "./windfield.js";
import { fetchS3Meta, sharedSource } from "./s3source.js";

const AHEAD_DEG = 5; // Vorausladen: höchstens so weit in Zugrichtung
const HSURF_UNIT = 20;

/** Standardatmosphäre: Höhe (m) einer Druckfläche, nur für die Vorauswahl. */
const stdHeight = (p) => 44330.8 * (1 - (p / 1013.25) ** 0.190263);

/** Sättigungsdampfdruck (hPa) über Wasser, Magnus. Muss zu dewpointC/
 *  relativeHumidityPct in windfield.js passen (RH -> q -> Td, RH). */
function specificHumidity(rhPct, tK, pHpa) {
  const tC = tK - 273.15;
  const e = (Math.max(rhPct, 0) / 100) * 6.112 * Math.exp((17.62 * tC) / (243.12 + tC));
  return (0.622 * e) / (pHpa - 0.378 * e);
}

export class S3WindField extends WindField {
  constructor(modelKey, opts = {}) {
    super(modelKey, opts);
    this.source = opts.source || sharedSource();
    this.metaImpl = opts.metaImpl || fetchS3Meta;
    this.trail = new Map(); // je Zielfläche: letzte Position und genutztes Fenster
  }

  async init(lat0, lon0, maxHeightM, tMinMs, tMaxMs, vmotion = "height", metExtras = false) {
    const list = Array.isArray(vmotion) ? vmotion : [vmotion];
    const p = metExtras || list.includes("pressure") || list.includes("theta");
    this.needs = {
      p, t: metExtras || list.includes("theta"),
      // w kostet je Fläche eine weitere Datei: nur holen, wenn gebraucht.
      w: metExtras || list.includes("z3d"),
      met: metExtras,
    };
    this.levels = this.model.levels;
    this.point(...this.corners(lat0, lon0)[0]).catch(() => {}); // Gelände schon anstoßen
    const meta = await this.metaImpl(this.model.dataset);
    this.chunkT = meta.chunk_time_length;
    this.endSec = meta.last_run_initialisation_time + this.model.maxForecastH * 3600;
    this.span = [tMinMs, tMaxMs];
    this.startDate = new Date(tMinMs).toISOString().slice(0, 10);
    this.endDate = new Date(tMaxMs).toISOString().slice(0, 10);
  }

  /** ti = fortlaufender Terminindex seit 1970 (nicht seit Fensterbeginn). */
  timeWeights(tMs) {
    const t = tMs / 1000;
    if (t > this.endSec) return null;
    const ti = Math.floor(t / this.model.stepSec);
    return { ti, tw: t / this.model.stepSec - ti };
  }

  // --- Abruf ----------------------------------------------------------------

  /** Zeile/Spalte eines Gitterpunkts; near-Schichten evtl. auf eigenem Gitter
   *  (dann nächste Zelle). Längengrad läuft über die Datumsgrenze um. */
  cell(iLat, iLon, ds) {
    const g = this.model.grid;
    if (!ds) {
      const n = Math.round(360 / g);
      return { name: this.model.dataset, y: iLat + Math.round(90 / g), x: mod(iLon + n / 2, n),
        nY: Math.round(180 / g) + 1, nX: n, unit: this.model.unit };
    }
    return { name: ds.name, y: clamp(Math.round((iLat * g - ds.lat0) / ds.dLat), 0, ds.nLat - 1),
      x: mod(Math.round((iLon * g + 180) / ds.dLon), ds.nLon), nY: ds.nLat, nX: ds.nLon, unit: ds.unit };
  }

  /** Zeitreihe einer Variablen am Gitterpunkt zu Termin ti: {arr, off}. */
  async series(varName, c, tc) {
    const [uy, ux] = c.unit;
    const y0 = Math.floor(c.y / uy) * uy, x0 = Math.floor(c.x / ux) * ux;
    const x1 = Math.min(c.nX, x0 + ux);
    const arr = await this.source.read(`data/${c.name}/${varName}/chunk_${tc}.om`,
      [[y0, Math.min(c.nY, y0 + uy)], [x0, x1], [0, this.chunkT]]);
    return { arr, off: ((c.y - y0) * (x1 - x0) + (c.x - x0)) * this.chunkT };
  }

  async loadElevation(iLat, iLon) {
    const c = this.cell(iLat, iLon), U = HSURF_UNIT;
    const y0 = Math.floor(c.y / U) * U, x0 = Math.floor(c.x / U) * U;
    const x1 = Math.min(c.nX, x0 + U);
    const arr = await this.source.read(`data/${c.name}/static/HSURF.om`,
      [[y0, Math.min(c.nY, y0 + U)], [x0, x1]]);
    const h = arr[(c.y - y0) * (x1 - x0) + (c.x - x0)];
    return h > -900 ? h : 0; // -999 = Wasser
  }

  levelVars(p) {
    const v = { z: `geopotential_height_${p}hPa`, u: `wind_u_component_${p}hPa`, v: `wind_v_component_${p}hPa` };
    if (this.needs.t) v.T = `temperature_${p}hPa`;
    if (this.needs.w) v.w = `vertical_velocity_${p}hPa`;
    if (this.needs.met) v.rh = `relative_humidity_${p}hPa`;
    if (this.needs.met && this.model.cloud) v.clc = `cloud_cover_${p}hPa`;
    return v;
  }

  nearVars(n) {
    const v = { u: `wind_u_component_${n.wind}`, v: `wind_v_component_${n.wind}` };
    if (this.needs.t && n.t) v.T = n.t;
    if (this.needs.met && n.rh) v.rh = n.rh;
    return v;
  }

  /** Eine Schicht (Druckfläche k bzw. "n0", "n1" …) am Punkt für ein Zeitstück. */
  loadLayer(pt, layer, tc) {
    const key = `${layer}|${tc}`;
    let p = pt.data.get(key);
    if (!p) {
      const near = typeof layer === "string" ? this.model.near[+layer.slice(1)] : null;
      const c = this.cell(pt.iLat, pt.iLon, near?.ds);
      const vars = Object.entries(near ? this.nearVars(near) : this.levelVars(this.levels[layer]));
      p = Promise.all(vars.map(([, name]) => this.series(name, c, tc)))
        .then((res) => {
          const out = Object.fromEntries(vars.map(([f], i) => [f, res[i]]));
          pt.ready.set(key, out);
          return out;
        });
      pt.data.set(key, p);
      p.catch(() => pt.data.delete(key));
    }
    return p;
  }

  async point(iLat, iLon) {
    const key = this.key(iLat, iLon);
    let p = this.points.get(key);
    if (!p) {
      const elevation = await this.loadElevation(iLat, iLon);
      p = this.points.get(key);
      if (!p) this.points.set(key, p = { iLat, iLon, elevation, data: new Map(), ready: new Map(), win: new Map() });
    }
    return p;
  }

  corners(lat, lon) {
    const { iLat, iLon } = this.cornerIndices(lat, lon);
    return [[iLat, iLon], [iLat + 1, iLon], [iLat, iLon + 1], [iLat + 1, iLon + 1]];
  }

  chunksOf(tt) {
    const a = Math.floor(tt.ti / this.chunkT), b = Math.floor((tt.ti + 1) / this.chunkT);
    return tt.tw > 0 && b !== a ? [a, b] : [a];
  }

  loadWindow(pt, win, tt) {
    const layers = [];
    if (win.near) this.model.near.forEach((_, i) => layers.push(`n${i}`));
    for (let k = win.lo; k <= win.hi; k++) layers.push(k);
    return Promise.all(layers.flatMap((l) => this.chunksOf(tt).map((tc) => this.loadLayer(pt, l, tc))));
  }

  async ensureCorners(lat, lon, target, tMs) {
    const tt = this.timeWeights(tMs);
    if (tt && target) this.warm(target, tt);
    const pts = await Promise.all(this.corners(lat, lon).map(([a, b]) => this.point(a, b)));
    if (!tt || !target) return;
    // Zugspur je Zielfläche; beim 3D-Lauf wandert die Zielhöhe mit.
    const key = target.type === "z3d" ? "z3d" : winKey(target);
    const last = this.trail.get(key);
    await Promise.all(pts.map(async (pt) => {
      const win = last ? { ...last.win } : this.firstWindow(pt, target);
      if (win.near) this.extendDown(pt, win);
      for (;;) {
        await this.loadWindow(pt, win, tt);
        const need = this.missing(this.snapshot(pt, win, tt), win, target);
        if (!need) break;
        if (need === "up") {
          if (win.hi >= this.levels.length - 1) break; // oberste Fläche
          win.hi++;
        } else if (win.lo > 0 && stdHeight(this.levels[win.lo - 1]) > pt.elevation + 300) {
          win.lo--;
        } else {
          win.near = true;
          this.extendDown(pt, win);
        }
      }
      // Je Zielfläche merken: mehrere Höhen rechnen gleichzeitig.
      pt.win.set(winKey(target), win);
    }));
    // Fürs nächste Mal: nur das tatsächlich genutzte Fenster.
    const win = this.usedWindow(pts, target, tt);
    this.trail.set(key, { lat, lon, tMs, win: win ?? last?.win ?? pts[0].win.get(winKey(target)) });
    if (last && win) this.lookAhead(last, lat, lon, tMs, win, tt);
  }

  /** Dateien der voraussichtlich nötigen Flächen und ihrer Nachbarn schon
   *  öffnen (zwei Anfragen je Datei), bevor das Gelände bekannt ist: sonst
   *  wartet jede Fenstererweiterung erst auf Metadaten. */
  warm(target, tt) {
    if (!this.source.file) return;
    const key = target.type === "z3d" ? "z3d" : winKey(target);
    const w = this.trail.get(key)?.win ?? this.firstWindow({ elevation: 0 }, target);
    const layers = [];
    if (w.near || stdHeight(this.levels[w.lo]) < 1500) this.model.near.forEach((n) => layers.push([n.ds?.name, this.nearVars(n)]));
    for (let k = Math.max(0, w.lo - 1); k <= Math.min(this.levels.length - 1, w.hi + 1); k++) {
      layers.push([null, this.levelVars(this.levels[k])]);
    }
    for (const [ds, vars] of layers) {
      for (const name of Object.values(vars)) {
        for (const tc of this.chunksOf(tt)) {
          this.source.file(`data/${ds ?? this.model.dataset}/${name}/chunk_${tc}.om`).catch(() => {});
        }
      }
    }
  }

  /** Erstes Fenster aus der Standardatmosphäre. */
  firstWindow(pt, target) {
    const L = this.levels;
    const above = (test) => { const k = L.findIndex(test); return k < 0 ? L.length - 1 : k; };
    if (target.type === "theta") {
      return { near: true, lo: 0, hi: above((p) => stdHeight(p) > pt.elevation + 2000) };
    }
    const hi = target.type === "pressure"
      ? above((p) => p <= target.value)
      : above((p) => stdHeight(p) >= target.value + (target.mode === "agl" ? pt.elevation : 0));
    const lo = Math.max(0, hi - 1);
    return { near: stdHeight(L[lo]) < pt.elevation + 150, lo, hi: Math.max(hi, 1) };
  }

  /** Mit bodennahen Schichten muss jede Fläche bis zum Boden dabei sein (sonst
   *  fehlt eine Zwischenschicht); deutlich unterirdische bleiben weg. */
  extendDown(pt, win) {
    while (win.lo > 0 && stdHeight(this.levels[win.lo]) > pt.elevation - 400) win.lo--;
  }

  /** Reicht das geladene Fenster, um die Zielfläche einzuschließen? */
  missing(col, win, target) {
    if (col.gap) return null; // Datenlücke: weitere Flächen helfen nicht
    const n = col.hAgl.length;
    if (!n) return "up";
    if (target.type === "theta") {
      if (!win.near) return "down";
      const th = col.T.map((T, k) => theta(T[0], col.p[k][0]));
      return th.some((x) => x >= target.value) ? null : "up";
    }
    if (target.type === "pressure") {
      if (!(col.p[n - 1][0] <= target.value)) return "up";
      return !win.near && col.p[0][0] < target.value ? "down" : null;
    }
    const h = target.type === "z3d" || target.mode === "amsl" ? target.value - col.elevation : target.value;
    if (!(col.hAgl[n - 1] >= h)) return "up";
    return !win.near && col.hAgl[0] > h ? "down" : null;
  }

  usedWindow(pts, target, tt) {
    let near = false, lo = Infinity, hi = 0;
    for (const pt of pts) {
      const col = this.snapshot(pt, pt.win.get(winKey(target)), tt);
      const c = col.gap ? { error: true } : resolveOnTarget(col, target, NOW);
      if (c.error) return null;
      for (const k of [c.k0, c.k1]) {
        const l = col.layer[k];
        if (typeof l === "string") near = true;
        else { lo = Math.min(lo, l); hi = Math.max(hi, l); }
      }
    }
    if (target.type === "theta") return { near: true, lo: 0, hi: Math.max(hi, 1) };
    if (lo === Infinity) return null; // ganz in den bodennahen Schichten
    return { near, lo, hi: Math.max(hi, 1) };
  }

  /** Den weiteren Weg geradeaus anstoßen, ohne darauf zu warten -- höchstens
   *  so weit, wie der Wind in der Restzeit des Laufs noch trägt. */
  lookAhead(last, lat, lon, tMs, win, tt) {
    const dy = lat - last.lat, dx = lon - last.lon, d = Math.hypot(dy, dx);
    const dt = tMs - last.tMs;
    if (d < 1e-6 || d > 5 || !dt) return;
    const rest = Math.abs((dt > 0 ? this.span[1] : this.span[0]) - tMs);
    const reach = Math.min(AHEAD_DEG, (d / Math.abs(dt)) * rest);
    for (let s = 1; s <= reach; s++) {
      const la = lat + (dy / d) * s, lo = lon + (dx / d) * s;
      if (!this.inBBox(la, lo)) return;
      for (const [a, b] of this.corners(la, lo)) {
        this.point(a, b).then((pt) => {
          const w = { ...win };
          if (w.near) this.extendDown(pt, w);
          return this.loadWindow(pt, w, tt);
        }).catch(() => { /* Vorausladen ist nur Komfort */ });
      }
    }
  }

  // --- Säule ----------------------------------------------------------------

  /** Säule am Punkt zum Zeitpunkt tt in der Form, die resolveOnTarget
   *  erwartet (je Schicht zwei gleiche „Termine“, s. NOW). */
  snapshot(pt, win, tt) {
    const at = (layer, f) => {
      const v = (ti) => {
        const s = pt.ready.get(`${layer}|${Math.floor(ti / this.chunkT)}`)?.[f];
        return s ? s.arr[s.off + (ti % this.chunkT)] : NaN;
      };
      const a = v(tt.ti);
      return tt.tw > 0 ? a + tt.tw * (v(tt.ti + 1) - a) : a;
    };
    const { elevation } = pt;
    let gap = false;
    const { t: needT, p: needP, w: needW, met } = this.needs;
    const pl = [];
    for (let k = win.lo; k <= win.hi; k++) {
      const z = at(k, "z");
      if (Number.isFinite(z)) pl.push({ layer: k, z, lnP: Math.log(this.levels[k]) });
      else gap = true;
    }
    const zNear = win.near ? elevation + this.model.near.at(-1).h : elevation;
    const free = pl.filter((l) => l.z > zNear + 1);
    for (const l of free) {
      l.u = at(l.layer, "u"); l.v = at(l.layer, "v");
      if (needT) l.T = at(l.layer, "T") + 273.15;
      if (needW) l.w = at(l.layer, "w");
      if (met) { l.rh = at(l.layer, "rh"); l.clc = this.model.cloud ? at(l.layer, "clc") : NaN; }
    }
    const near = !win.near ? [] : this.model.near.map((n, i) => {
      const id = `n${i}`, l = { layer: id, z: elevation + n.h, u: at(id, "u"), v: at(id, "v") };
      l.lnP = lnPAt(pl, l.z);
      if (needT) l.T = n.t ? at(id, "T") + 273.15 : NaN;
      if (met) { l.rh = n.rh ? at(id, "rh") : NaN; l.clc = free[0]?.clc ?? NaN; }
      return l;
    });
    // Lücken der bodennahen Schichten (z. B. T in 100 m beim ECMWF) linear in
    // der Höhe zwischen unterster Schicht und erster freier Fläche schließen.
    const top = free[0];
    near.forEach((l) => {
      const f = top ? (l.z - near[0].z) / (top.z - near[0].z) : 0;
      const fill = (x0, x1) => x0 + f * ((x1 ?? x0) - x0);
      if (needT && !Number.isFinite(l.T)) l.T = fill(near[0].T, top?.T);
      if (met && !Number.isFinite(l.rh)) l.rh = fill(near[0].rh, top?.rh);
      if (needW) l.w = fill(0, top?.w); // am Boden kein Auf-/Abwind
    });
    const all = [...near, ...free];
    const col = (f) => all.map((l) => { const x = f(l); return [x, x]; });
    return {
      gap, elevation, layer: all.map((l) => l.layer), hAgl: all.map((l) => l.z - elevation),
      u: col((l) => l.u), v: col((l) => l.v),
      p: needP ? col((l) => Math.exp(l.lnP)) : null,
      T: needT ? col((l) => l.T) : null,
      w: needW ? col((l) => l.w) : null,
      q: met ? col((l) => specificHumidity(l.rh, l.T, Math.exp(l.lnP))) : null,
      clc: met ? col((l) => l.clc) : null,
    };
  }

  resolveColumn(pt, target, tt) {
    const col = this.snapshot(pt, pt.win.get(winKey(target)), tt);
    if (col.gap || !col.hAgl.length) return { error: "Keine Modelldaten für Ort/Zeit" };
    return { ...resolveOnTarget(col, target, NOW), col };
  }

  async diagnoseAt(lat, lon, heightM, mode, tMs) {
    const target = { type: "height", mode, value: heightM };
    const tt = this.timeWeights(tMs);
    if (!tt) return { error: "Startzeit außerhalb des Datenzeitraums" };
    await this.ensureCorners(lat, lon, target, tMs);
    let P = 0, TH = 0, Z = 0;
    for (const [wt, a, b] of this.bilinearWeights(lat, lon)) {
      const pt = this.points.get(this.key(a, b));
      const c = this.resolveColumn(pt, target, tt);
      if (c.error) return c;
      Z += wt * (pt.elevation + c.hAgl);
      if (c.p != null) P += wt * c.p;
      if (c.tK != null) TH += wt * theta(c.tK, c.p);
    }
    return { p: P || null, theta: TH || null, zAmsl: Z };
  }

  /** Modellgelände (bilinear) an einem Ort, ohne init(). */
  async terrainAt(lat, lon) {
    await Promise.all(this.corners(lat, lon).map(([a, b]) => this.point(a, b)));
    return this.elevationAt(lat, lon);
  }

  debugCorner(p, c, wt, iLat, iLon) {
    const g = this.model.grid;
    const name = (k) => (typeof c.col.layer[k] === "string"
      ? `${this.model.near[+c.col.layer[k].slice(1)].h} m` : `${this.levels[c.col.layer[k]]} hPa`);
    return {
      Gitterpunkt: `${(iLat * g).toFixed(3)},${(iLon * g).toFixed(3)}`,
      Gewicht: +wt.toFixed(3),
      Schicht: `${name(c.k0)} – ${name(c.k1)}`,
      "hAGL-Bracket": `${Math.round(c.col.hAgl[c.k0])}–${Math.round(c.col.hAgl[c.k1])} m`,
      hw: +c.hw.toFixed(3),
      "u/v [m/s]": `${c.u.toFixed(2)}/${c.v.toFixed(2)}`,
    };
  }
}

const winKey = (t) => `${t.type}|${t.mode ?? ""}|${t.value}`;
const NOW = { ti: 0, tw: 0 }; // snapshot() liefert schon den Zeitpunkt
const mod = (a, n) => ((a % n) + n) % n;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

/** ln p in der Höhe z aus den Druckflächen (linear in z, außerhalb mit der
 *  Steigung der nächsten beiden; unterirdische Flächen zählen hier mit). */
function lnPAt(pl, z) {
  if (pl.length < 2) return NaN;
  let k = pl.findIndex((l) => l.z >= z);
  if (k < 0) k = pl.length - 1;
  k = Math.max(1, k);
  const a = pl[k - 1], b = pl[k];
  return a.lnP + ((z - a.z) / (b.z - a.z)) * (b.lnP - a.lnP);
}
