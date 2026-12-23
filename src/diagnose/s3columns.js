// Gittersäulen für PressureField aus Open-Meteos S3-Bucket statt aus der
// Historical-Forecast-API: gleiche Daten (jüngste Läufe aneinandergesetzt),
// aber ohne deren Aufruflimits. Die Rechnung bleibt in pressurefield.js; hier
// entsteht nur, was sonst die API liefert -- auch die Größen, die sie selbst
// ableitet (Geländehöhe aus dem 90-m-Modell, Bodendruck aus dem Druck auf NN).
//
// Gelesen werden immer die Zeitreihen-Dateien (data/…/chunk_N.om), auch bei
// AROME: sie reichen Jahre zurück, die Termindateien der Vorhersageseite nur
// rund 8 Tage. Eine Fahrt braucht wenige Gitterpunkte, das bleibt sparsam.
// Zwei Bauarten: [Zeile, Spalte, Zeit] und bei älteren Dateien (gesehen: 2024)
// [Gitterpunkt, Zeit].

import { MODELS } from "../config.js";
import { S3WindField } from "../s3field.js";
import { fetchS3Meta, sharedSource } from "../s3source.js";

const DEM = "data/copernicus_dem90/static";
const DEM_ROWS = 1200; // Zeilen je Breitengrad
const DEM_BLOCK = 60;
const missingFile = (err) => { if ([403, 404].includes(err.status)) return null; throw err; };

/** Bodendruck (hPa) aus Druck auf NN, 2-m-Temperatur (°C) und Höhe, wie in
 *  der Open-Meteo-API (Standardgradient 6,5 K/km). */
export function surfacePressure(pMsl, tC, elev) {
  return pMsl * (1 - (0.0065 * elev) / (tC + 0.0065 * elev + 273.15)) ** 5.257;
}

export class S3Columns {
  constructor(modelKey, { source = sharedSource(), metaImpl = fetchS3Meta } = {}) {
    this.model = MODELS[modelKey];
    this.source = source;
    this.metaImpl = metaImpl;
    this.grid = new S3WindField(modelKey, { source }); // nur für cell()
    this.stepSec = this.model.stepSec;
  }

  /** Termine, die den Zeitraum einschließen (Unix-Sekunden in `times`). */
  async init(tMinMs, tMaxMs) {
    this.chunkT = (await this.metaImpl(this.model.dataset)).chunk_time_length;
    const a = Math.floor(tMinMs / 1000 / this.stepSec), b = Math.ceil(tMaxMs / 1000 / this.stepSec);
    this.steps = Array.from({ length: Math.max(b - a, 1) + 1 }, (_, i) => a + i);
    this.times = this.steps.map((s) => s * this.stepSec);
  }

  /** Werte einer Größe an einer Zelle zu allen Terminen (null = fehlt). */
  async series(dataset, name, c) {
    const chunks = new Map();
    await Promise.all([...new Set(this.steps.map((s) => Math.floor(s / this.chunkT)))].map(async (tc) => {
      const path = `data/${dataset}/${name}/chunk_${tc}.om`;
      chunks.set(tc, await (async () => {
        const dims = (await this.source.file(path)).getDimensions();
        const old = dims.length === 2, nT = dims.at(-1);
        // Block einer Zeile, damit Nachbarzellen denselben Abruf teilen.
        const ux = c.unit[1], pos = old ? c.y * c.nX + c.x : c.x;
        const x0 = Math.floor(pos / ux) * ux, x1 = Math.min(old ? dims[0] : c.nX, x0 + ux);
        const arr = await this.source.read(path, [...(old ? [] : [[c.y, c.y + 1]]), [x0, x1], [0, nT]]);
        return { arr, off: (pos - x0) * nT };
      })().catch(missingFile));
    }));
    return this.steps.map((s) => {
      const k = chunks.get(Math.floor(s / this.chunkT));
      const v = k ? k.arr[k.off + (s % this.chunkT)] : NaN;
      return Number.isFinite(v) ? v : null;
    });
  }

  /** Modellgelände eines Datensatzes; Wasser und Fehlendes = 0. */
  async modelElevation(dataset, c) {
    const U = 20, y0 = Math.floor(c.y / U) * U, x0 = Math.floor(c.x / U) * U, x1 = Math.min(c.nX, x0 + U);
    const arr = await this.source.read(`data/${dataset}/static/HSURF.om`, [[y0, Math.min(c.nY, y0 + U)], [x0, x1]]);
    const h = arr[(c.y - y0) * (x1 - x0) + (c.x - x0)];
    return h > -900 ? h : 0;
  }

  /** Echte Geländehöhe (Copernicus-DEM, 90 m), dieselbe wie in der API. */
  async demElevation(lat, lon) {
    const path = `${DEM}/lat_${Math.floor(lat)}.om`;
    const [, nX] = (await this.source.file(path)).getDimensions();
    const y = Math.min(DEM_ROWS - 1, Math.floor((lat - Math.floor(lat)) * DEM_ROWS + 1e-6));
    const x = Math.floor((lon + 180) * (nX / 360) + 1e-6) % nX;
    const y0 = Math.floor(y / DEM_BLOCK) * DEM_BLOCK, x0 = Math.floor(x / DEM_BLOCK) * DEM_BLOCK;
    const x1 = Math.min(nX, x0 + DEM_BLOCK);
    const arr = await this.source.read(path, [[y0, Math.min(DEM_ROWS, y0 + DEM_BLOCK)], [x0, x1]]);
    const h = arr[(y - y0) * (x1 - x0) + (x - x0)];
    return h > -900 ? h : 0;
  }

  /** Liegt der Gitterpunkt im Datengitter? (cell() würde auf den Rand klemmen.) */
  inside(iLat, iLon) {
    const { grid: g, bbox: b } = this.model, lat = iLat * g, lon = iLon * g;
    return lat > b.latMin - g / 2 && lat < b.latMax + 1.5 * g && lon > b.lonMin - g / 2 && lon < b.lonMax + 1.5 * g;
  }

  /** 10-m-Wind an einem Gitterpunkt zu allen Terminen: [[u, v] | null, …]. */
  async wind10(iLat, iLon) {
    if (!this.inside(iLat, iLon)) return this.steps.map(() => null);
    const n = this.model.near[0], c = this.grid.cell(iLat, iLon, n.ds), ds = n.ds?.name ?? this.model.dataset;
    const [u, v] = await Promise.all(["u", "v"].map((k) => this.series(ds, `wind_${k}_component_10m`, c)));
    return pairs(u, v);
  }

  /** Säule in der Form, mit der PressureField rechnet. */
  async column(iLat, iLon, levels) {
    const g = this.model.grid, { dataset } = this.model;
    if (!this.inside(iLat, iLon)) return { elev: NaN, psfc: [], w10: this.steps.map(() => null), lev: [] };
    const c = this.grid.cell(iLat, iLon), near = this.model.near[0];
    const cNear = this.grid.cell(iLat, iLon, near.ds), dsNear = near.ds?.name ?? dataset;
    const [w10, elev, hModel, pMsl, t2, lev] = await Promise.all([
      this.wind10(iLat, iLon),
      this.demElevation(iLat * g, iLon * g),
      this.modelElevation(dsNear, cNear),
      this.series(dataset, "pressure_msl", c),
      this.series(dsNear, "temperature_2m", cNear),
      Promise.all(levels.map(async (p) => {
        const [z, u, v] = await Promise.all(
          [`geopotential_height_${p}hPa`, `wind_u_component_${p}hPa`, `wind_v_component_${p}hPa`]
            .map((name) => this.series(dataset, name, c)));
        return { p, z, w: pairs(u, v) };
      })),
    ]);
    const psfc = pMsl.map((p, i) => (p == null || t2[i] == null ? null
      : surfacePressure(p, t2[i] + 0.0065 * (hModel - elev), elev)));
    return { elev, psfc, w10, lev };
  }
}

const pairs = (u, v) => u.map((x, i) => (x == null || v[i] == null ? null : [x, v[i]]));
