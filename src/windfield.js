import { API_BASES, MODELS } from "./config.js";
import { fetchWithFallback } from "meteokit/apifetch";
import { runParam } from "./modelruns.js";

const KMH_TO_MS = 1 / 3.6;
const MAX_POINTS_PER_REQUEST = 10;
const KAPPA = 0.2854; // R/cp trockene Luft

/**
 * Windfeld eines Modells: holt u/v (und je nach Vertikaloption p, T, w) auf
 * nativen ICON-Modellleveln, cacht sie je Gitterpunkt und liefert horizontal
 * bilinear, vertikal und zeitlich linear interpolierten Wind.
 *
 * Vertikal-Zielflächen (target):
 *   {type:"height",   mode:"agl"|"amsl", value: m}  konstante Höhe
 *   {type:"pressure", value: hPa}                   isobar
 *   {type:"theta",    value: K}                     isentrop
 *   {type:"z3d",      value: m AMSL}                3D mit Modell-w
 */
export class WindField {
  constructor(modelKey, { fetchImpl, wVarPrefix = null, debug = false, signal = null, run = null } = {}) {
    this.model = MODELS[modelKey];
    if (!this.model) throw new Error(`Unbekanntes Modell: ${modelKey}`);
    this.modelKey = modelKey;
    this.fetch = fetchImpl || fetch.bind(globalThis);
    this.wVarPrefix = wVarPrefix; // z. B. "vertical_velocity", sobald verfügbar
    this.debug = debug; // Konsolen-Monitor: loggt jeden Interpolationsaufruf
    this.signal = signal; // AbortSignal: bricht laufende Windfeld-Requests ab
    // Einzelner Modelllauf {sec, endSec} (s. modelruns.js); null = jüngste
    // Läufe aneinandergesetzt (Serverstandard).
    this.run = run;
    this.forecastHours = null;
    this.points = new Map();
    this.levels = null;
    this.times = null;
    this.units = {};
    this.needs = { p: false, t: false, w: false };
    this.startDate = null;
    this.endDate = null;
    this.pending = new Map();
  }

  /** Prüft je Modell, ob der Server Modell-Vertikalgeschwindigkeit anbietet.
   *  Zählt nur, wenn auch echte Werte kommen — eine Variable, die (noch)
   *  ausschließlich null liefert, gilt als nicht verfügbar. */
  static async detectWVariable(modelKey = "icon_eu", fetchImpl = fetch.bind(globalThis)) {
    const model = MODELS[modelKey];
    for (const prefix of ["wind_w", "vertical_velocity", "w"]) {
      try {
        const varName = `${prefix}_level${model.nLevels - 5}`;
        const pathAndQuery = `/v1/forecast?latitude=50&longitude=10` +
          `&hourly=${varName}&models=${model.apiModel}&forecast_days=1`;
        const resp = await fetchWithFallback(API_BASES, pathAndQuery, { fetchImpl, sourceKey: modelKey });
        if (!resp.ok) continue;
        const d = await resp.json();
        if (d.error) continue;
        // Variable existiert: mit Werten -> verfügbar; nur null -> (noch)
        // nicht verfügbar. Weitere Kandidatennamen dann nicht mehr proben.
        const vals = d.hourly?.[varName];
        return Array.isArray(vals) && vals.some((v) => v != null && Number.isFinite(v))
          ? prefix
          : null;
      } catch {
        /* Kandidat nicht verfügbar */
      }
    }
    return null;
  }

  inBBox(lat, lon) {
    const b = this.model.bbox;
    return lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax;
  }

  /**
   * Levelfenster aus Sondierung am Startpunkt, Zeitfenster fixieren und
   * anhand der Vertikaloption festlegen, welche Variablen geholt werden.
   */
  async init(lat0, lon0, maxHeightM, tMinMs, tMaxMs, vmotion = "height", metExtras = false) {
    // vmotion darf ein Array sein (Methodenvergleich): die benötigten
    // Variablen sind dann die Vereinigung aller Methoden.
    const list = Array.isArray(vmotion) ? vmotion : [vmotion];
    this.needs = {
      p: list.some((v) => v === "pressure" || v === "theta"),
      t: list.includes("theta"),
      // w unabhängig von der Methode holen, nicht nur bei z3d -- der Server
      // wird je Modell ohnehin schon unabhängig von der Methodenwahl auf w
      // geprüft (s. app.js `updateWDetection`), das kostet hier also nichts
      // zusätzlich. Bei anderen Methoden ist w nur zusätzliche Diagnose
      // (Trajektorienverlauf-Panel: "muss ich gegen Hebung/Absinken
      // ankämpfen, um die Höhe zu halten?") und bleibt bei fehlendem
      // Server-Support einfach leer -- nur z3d braucht es zwingend.
      w: list.includes("z3d") || !!this.wVarPrefix,
      met: metExtras, // T, Td/RH (aus q+p+T) an den Rechenpunkten mitführen
    };
    if (list.includes("z3d") && !this.wVarPrefix) {
      throw new Error("Server liefert (noch) keine Modell-Vertikalgeschwindigkeit");
    }
    // Diagnose von p0/θ0 am Start braucht p und T auch bei anderen Optionen;
    // die Zusatzparameter brauchen beides ebenfalls (Td aus q und p).
    if (this.needs.p || metExtras) {
      this.needs.p = true;
      this.needs.t = true;
    }

    const n = this.model.nLevels;
    const d0 = new Date(Math.min(tMinMs, tMaxMs) - 3600e3);
    const d1 = new Date(Math.max(tMinMs, tMaxMs) + 3600e3);
    this.startDate = d0.toISOString().slice(0, 10);
    this.endDate = d1.toISOString().slice(0, 10);

    if (this.run) {
      // Nie über das Laufende hinaus: dort kämen null-Werte statt eines
      // sauberen Endes der Zeitreihe („Ende des Datenzeitraums“).
      const avail = (this.run.endSec - this.run.sec) / 3600 + 1;
      const want = Math.ceil(Math.max(tMinMs, tMaxMs) / 3600e3 - this.run.sec / 3600) + 2;
      this.forecastHours = Math.max(2, Math.min(avail, want));
    }

    const vars = [];
    for (let l = 1; l <= n; l++) vars.push(`height_agl_level${l}`);
    const probe = await this.request([[lat0, lon0]], vars);
    const h = probe[0];

    // Isobare/isentrope/3D-Flächen können absinken/aufsteigen: großzügigerer
    // Puffer als bei konstanter Höhe. Faktor 1.3 für Geländeeinfluss.
    const buffer = list.every((v) => v === "height") ? 1200 : 2500;
    const requiredTop = (maxHeightM + buffer) * 1.3;
    const levels = [];
    for (let l = n; l >= 1; l--) {
      const hl = firstFinite(h[`height_agl_level${l}`]);
      levels.push(l);
      if (hl != null && hl >= requiredTop) break;
    }
    this.levels = levels; // levels[0] = unterstes Level
  }

  levelVars() {
    const vars = [];
    for (const l of this.levels) {
      vars.push(`wind_u_component_level${l}`, `wind_v_component_level${l}`, `height_agl_level${l}`);
      if (this.needs.p) vars.push(`pressure_level${l}`);
      if (this.needs.t) vars.push(`temperature_level${l}`);
      // RH is derived from q+p+T (Magnus); no model relative_humidity fetch.
      if (this.needs.met) vars.push(`specific_humidity_level${l}`);
      if (this.needs.met) vars.push(`cloud_cover_level${l}`);
      if (this.needs.w) vars.push(`${this.wVarPrefix}_level${l}`);
    }
    // weather_code (WW) ist ein reines Bodenfeld ohne Level-Suffix; T und RH
    // in 2 m dazu für Schneeregen, den der ICON-Code nicht kennt
    // (meteokit/precipphase).
    if (this.needs.met) vars.push("weather_code", "temperature_2m", "relative_humidity_2m");
    return vars;
  }

  key(iLat, iLon) {
    return `${iLat},${iLon}`;
  }

  cornerIndices(lat, lon) {
    const g = this.model.grid;
    return { iLat: Math.floor(lat / g + 1e-9), iLon: Math.floor(lon / g + 1e-9) };
  }

  async ensureCorners(lat, lon) {
    const { iLat, iLon } = this.cornerIndices(lat, lon);
    const wanted = [
      [iLat, iLon], [iLat + 1, iLon], [iLat, iLon + 1], [iLat + 1, iLon + 1],
    ];
    const anyMissing = wanted.some(([a, b]) =>
      !this.points.has(this.key(a, b)) && !this.pending.has(this.key(a, b)));
    if (anyMissing) {
      // Block-Prefetch: gleich die 4x4-Umgebung holen — die Trajektorie
      // kommt ohnehin dorthin, und ein großer Request schlägt viele kleine.
      const g = this.model.grid;
      const b0 = this.model.bbox;
      const block = [];
      for (let a = iLat - 1; a <= iLat + 2; a++) {
        for (let b = iLon - 1; b <= iLon + 2; b++) {
          const inCore = wanted.some(([wa, wb]) => wa === a && wb === b);
          const inBox = a * g >= b0.latMin && a * g <= b0.latMax &&
            b * g >= b0.lonMin && b * g <= b0.lonMax;
          if ((inCore || inBox) && !this.points.has(this.key(a, b)) && !this.pending.has(this.key(a, b))) {
            block.push([a, b]);
          }
        }
      }
      const coords = block.map(([a, b]) => [a * g, b * g]);
      const p = this.fetchPoints(coords, block);
      for (const [a, b] of block) this.pending.set(this.key(a, b), p);
      try {
        await p;
      } finally {
        for (const [a, b] of block) this.pending.delete(this.key(a, b));
      }
    }
    const stillPending = wanted
      .map(([a, b]) => this.pending.get(this.key(a, b)))
      .filter(Boolean);
    if (stillPending.length) await Promise.all(stillPending);
  }

  async fetchPoints(coords, indices) {
    const vars = this.levelVars();
    const jobs = [];
    for (let i = 0; i < coords.length; i += MAX_POINTS_PER_REQUEST) {
      const chunk = coords.slice(i, i + MAX_POINTS_PER_REQUEST);
      const idx = indices.slice(i, i + MAX_POINTS_PER_REQUEST);
      jobs.push(this.request(chunk, vars, true).then((results) => {
        results.forEach((r, j) => this.storePoint(idx[j][0], idx[j][1], r));
      }));
    }
    await Promise.all(jobs);
  }

  storePoint(iLat, iLon, r) {
    const L = this.levels.length;
    if (!this.times) this.times = r.__times;
    const T = this.times.length;
    const wUnit = this.needs.w ? unitFactor(this.units[`${this.wVarPrefix}_level${this.levels[0]}`]) : 1;
    // q in kg/kg führen; die API liefert je nach Variable g/kg.
    const qUnit = this.units[`specific_humidity_level${this.levels[0]}`] === "g/kg" ? 1e-3 : 1;
    const point = {
      elevation: r.__elevation,
      hAgl: new Float64Array(L),
      u: [], v: [],
      p: this.needs.p ? [] : null,
      T: this.needs.t ? [] : null,
      w: this.needs.w ? [] : null,
      q: this.needs.met ? [] : null,
      rh: this.needs.met ? [] : null,
      clc: this.needs.met ? [] : null,
      ww: this.needs.met ? toArray(r.weather_code, T, 1) : null,
      t2m: this.needs.met ? toArray(r.temperature_2m, T, 1) : null,
      rh2m: this.needs.met ? toArray(r.relative_humidity_2m, T, 1) : null,
    };
    for (let k = 0; k < L; k++) {
      const l = this.levels[k];
      point.u.push(toArray(r[`wind_u_component_level${l}`], T, KMH_TO_MS));
      point.v.push(toArray(r[`wind_v_component_level${l}`], T, KMH_TO_MS));
      if (point.p) point.p.push(toArray(r[`pressure_level${l}`], T, 1));
      if (point.T) point.T.push(toArray(r[`temperature_level${l}`], T, 1, 273.15));
      if (point.w) point.w.push(toArray(r[`${this.wVarPrefix}_level${l}`], T, wUnit));
      if (point.q) point.q.push(toArray(r[`specific_humidity_level${l}`], T, qUnit));
      if (point.rh) point.rh.push(toArray(r[`relative_humidity_level${l}`], T, 1));
      if (point.clc) point.clc.push(toArray(r[`cloud_cover_level${l}`], T, 1));
      const h = firstFinite(r[`height_agl_level${l}`]);
      point.hAgl[k] = h == null ? NaN : h;
    }
    this.points.set(this.key(iLat, iLon), point);
  }

  /** Netzwerkfehler (z. B. kurzer Neustart von Michaels Server während eines
   *  GRIB-Imports) sind meist binnen Sekunden vorbei — bei langen Trajektorien
   *  mit vielen Nachlade-Runden lohnt sich ein paar Mal erneut zu versuchen,
   *  bevor der Lauf als gescheitert gemeldet wird. Jeder Versuch läuft über
   *  die Host-Kette (API_BASES, meteokit/apifetch): erst wenn ALLE Hosts
   *  scheitern, zählt das als Fehlversuch. */
  async fetchWithRetry(pathAndQuery, attempts = 3, delayMs = 1500) {
    for (let i = 0; i < attempts; i++) {
      try {
        const resp = await fetchWithFallback(API_BASES, pathAndQuery, {
          fetchImpl: this.fetch, signal: this.signal, sourceKey: this.modelKey,
        });
        if ((resp.status >= 500 || resp.status === 429) && i < attempts - 1) {
          await sleep(delayMs * (i + 1));
          continue;
        }
        return resp;
      } catch (err) {
        // Abbruch durch den Nutzer nicht als Netzwerkfehler behandeln/erneut
        // versuchen — sofort durchreichen, damit der Aufrufer sauber stoppt.
        if (err.name === "AbortError") throw err;
        if (i === attempts - 1) {
          throw new Error("Wetterserver kurzzeitig nicht erreichbar (Verbindung abgelehnt) – bitte erneut versuchen.");
        }
        await sleep(delayMs * (i + 1));
      }
    }
  }

  async request(coords, vars, withMeta = false) {
    const params = new URLSearchParams({
      latitude: coords.map((c) => round5(c[0])).join(","),
      longitude: coords.map((c) => round5(c[1])).join(","),
      hourly: vars.join(","),
      models: this.model.apiModel,
      timeformat: "unixtime",
      ...(this.run
        ? { run: runParam(this.run.sec), forecast_hours: String(this.forecastHours) }
        : { start_date: this.startDate, end_date: this.endDate }),
      cell_selection: "nearest",
    });
    const resp = await this.fetchWithRetry(`/v1/forecast?${params}`);
    const body = await resp.text();
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      // Der Server streamt manche Fehler als Klartext.
      throw new Error(`Serverfehler: ${body.slice(0, 180)}`);
    }
    if (!resp.ok || data.error) {
      throw new Error(data.reason ? `API-Fehler: ${data.reason.slice(0, 180)}` : `API-Fehler ${resp.status}`);
    }
    const arr = Array.isArray(data) ? data : [data];
    return arr.map((d) => {
      Object.assign(this.units, d.hourly_units || {});
      const out = d.hourly || {};
      if (withMeta) {
        out.__times = d.hourly.time;
        out.__elevation = d.elevation;
      }
      return out;
    });
  }

  timeWeights(tMs) {
    const t = tMs / 1000;
    const times = this.times;
    if (t < times[0] || t > times[times.length - 1]) return null;
    const ti = Math.min(Math.floor((t - times[0]) / 3600), times.length - 2);
    return { ti, tw: (t - times[ti]) / 3600 };
  }

  bilinearWeights(lat, lon) {
    const g = this.model.grid;
    const { iLat, iLon } = this.cornerIndices(lat, lon);
    const fy = lat / g - iLat;
    const fx = lon / g - iLon;
    return [
      [(1 - fy) * (1 - fx), iLat, iLon],
      [fy * (1 - fx), iLat + 1, iLon],
      [(1 - fy) * fx, iLat, iLon + 1],
      [fy * fx, iLat + 1, iLon + 1],
    ];
  }

  /**
   * Wind (u, v [, w] in m/s) auf der Zielfläche `target` samt diagnostizierter
   * absoluter Höhe zAmsl. Liefert {error} an Gebiets-/Zeit-/Datengrenzen.
   */
  async windAt(lat, lon, target, tMs) {
    if (!this.inBBox(lat, lon)) return { error: "Rand des Modellgebiets erreicht" };
    await this.ensureCorners(lat, lon, target, tMs);
    const tt = this.timeWeights(tMs);
    if (!tt) return { error: "Ende des Datenzeitraums erreicht" };

    let U = 0, V = 0, W = 0, Z = 0, P = 0, TK = 0, Q = 0, RH = 0, CLC = 0;
    const dbg = this.debug ? [] : null;
    const weights = this.bilinearWeights(lat, lon);
    const groundErr = this.groundCheck(weights, target);
    if (groundErr) return groundErr;
    for (const [wt, a, b] of weights) {
      const p = this.points.get(this.key(a, b));
      if (!p) return { error: "Datenlücke im Gitter" };
      const c = this.resolveColumn(p, target, tt);
      if (c.error) return c;
      U += wt * c.u;
      V += wt * c.v;
      W += wt * (c.w ?? 0);
      Z += wt * (p.elevation + c.hAgl);
      P += wt * (c.p ?? 0);
      TK += wt * (c.tK ?? 0);
      Q += wt * (c.q ?? 0);
      RH += wt * (c.rh ?? 0);
      CLC += wt * (c.clc ?? 0);
      if (dbg) dbg.push(this.debugCorner(p, c, wt, a, b, tt));
    }
    if (!Number.isFinite(U) || !Number.isFinite(V)) return { error: "Fehlende Winddaten (Modelllauf unvollständig)" };
    // Fehlendes w darf nicht stillschweigend zu NaN-Höhen führen — sauber
    // stoppen statt physikalisch falsch weiterrechnen.
    if (this.needs.w && !Number.isFinite(W)) return { error: "Modell-w fehlt am Rechenpunkt (null-Werte)" };
    let met;
    if (this.needs.met) {
      const tC = TK - 273.15;
      const rh = relativeHumidityPct(Q, P, tC) ?? (Number.isFinite(RH) ? RH : null);
      met = {
        t: tC, td: dewpointC(Q, P, tC, RH), rh, p: P,
        clc: Number.isFinite(CLC) ? CLC : null,
        ...this.groundWeatherAt(weights, tt),
      };
    }
    if (dbg) {
      const tgt = `${target.type}=${Math.round(target.value)}${target.mode ? ` ${target.mode}` : ""}`;
      console.debug(
        `[traj] ${new Date(tMs).toISOString().slice(0, 16)}Z ` +
        `${lat.toFixed(4)}°N ${lon.toFixed(4)}°E  ${tgt}  ` +
        `u=${U.toFixed(2)} v=${V.toFixed(2)}${this.needs.w ? ` w=${W.toFixed(3)}` : ""} m/s  ` +
        `z=${Math.round(Z)} m NN`,
      );
      console.table(dbg);
    }
    // Absolute Zielhöhe: z ist per Definition die Zielhöhe. Die Säulen-Summe
    // wiche am Hang davon ab, weil unter Gelände liegende Ecken aufs unterste
    // Level geklemmt sind (sonst bis ~100 m Überhöhung kurz vor dem Stopp).
    if (target.type === "z3d" || (target.type === "height" && target.mode === "amsl")) Z = target.value;
    return { u: U, v: V, w: this.needs.w ? W : undefined, zAmsl: Z, met };
  }

  /** Zielfläche in einer Gittersäule (überschrieben in s3field.js, wo die
   *  Säule erst für den Zeitpunkt aufgebaut wird). */
  resolveColumn(pt, target, tt) {
    return resolveOnTarget(pt, target, tt);
  }

  /** Absolute Zielhöhen (konstant NN, 3D) unter dem Modellgelände am Ort
   *  beenden die Trajektorie. Maßgeblich ist die bilinear interpolierte
   *  Orographie an der Position -- dieselbe, aus der auch zAmsl entsteht --,
   *  nicht jede einzelne Säule: am Hang liegt sonst schon eine Gitterweite
   *  vorher eine Ecke über der Zielhöhe. Solche Ecken klemmt heightBracket
   *  weiter aufs unterste Level (Effekt auf eine Gitterzelle begrenzt). */
  groundCheck(weights, target) {
    const absolute = target.type === "z3d" || (target.type === "height" && target.mode === "amsl");
    if (!absolute) return null;
    let E = 0;
    for (const [wt, a, b] of weights) {
      const p = this.points.get(this.key(a, b));
      if (!p) return { error: "Datenlücke im Gitter" };
      E += wt * p.elevation;
    }
    if (!(target.value < E)) return null;
    return { error: target.type === "z3d" ? "Trajektorie erreicht den Boden" : "Gelände über Zielhöhe (Höhe über NN)" };
  }

  /** Eine Zeile des Konsolen-Monitors: welcher Gitterpunkt mit welchem
   *  Gewicht, welche ICON-Level als Bracket, und p/T dort (falls geladen). */
  debugCorner(p, c, wt, iLat, iLon, tt) {
    const g = this.model.grid;
    const row = {
      Gitterpunkt: `${(iLat * g).toFixed(3)},${(iLon * g).toFixed(3)}`,
      Gewicht: +wt.toFixed(3),
      Level: `${this.levels[c.k1]}–${this.levels[c.k0]}`,
      "hAGL-Bracket": `${Math.round(p.hAgl[c.k0])}–${Math.round(p.hAgl[c.k1])} m`,
      hw: +c.hw.toFixed(3),
      "u/v [m/s]": `${c.u.toFixed(2)}/${c.v.toFixed(2)}`,
    };
    const at = (arr) => levelValueAtT(arr[c.k0], tt) + c.hw * (levelValueAtT(arr[c.k1], tt) - levelValueAtT(arr[c.k0], tt));
    if (p.p) row["p [hPa]"] = +at(p.p).toFixed(1);
    if (p.T) row["T [°C]"] = +(at(p.T) - 273.15).toFixed(1);
    if (p.w) row["w [m/s]"] = +at(p.w).toFixed(3);
    return row;
  }

  /** WMO-Wettercode am Boden — eine Kategorie, keine physikalische Größe,
   *  daher nächster Gitterpunkt und nächste Stunde statt bilinearer/zeitlicher
   *  Mittelung wie bei den stetigen Feldern. T (°C) und RH (%) in 2 m gelten
   *  für denselben Punkt und Termin: Sie entscheiden zusammen mit dem Code
   *  über Schneeregen. */
  groundWeatherAt(weights, tt) {
    const [, a, b] = weights.reduce((best, w) => (w[0] > best[0] ? w : best));
    const p = this.points.get(this.key(a, b));
    if (!p || !p.ww) return { ww: null, t2m: null, rh2m: null };
    const ti = Math.min(tt.ti + (tt.tw >= 0.5 ? 1 : 0), p.ww.length - 1);
    const at = (arr) => (Number.isFinite(arr[ti]) ? arr[ti] : null);
    const ww = at(p.ww);
    return { ww: ww == null ? null : Math.round(ww), t2m: at(p.t2m), rh2m: at(p.rh2m) };
  }

  /** Modell-Geländehöhe (bilinear) aus dem Cache — nur für Positionen, an
   *  denen bereits Wind interpoliert wurde (z. B. Trajektorienpunkte). */
  elevationAt(lat, lon) {
    let E = 0;
    for (const [wt, a, b] of this.bilinearWeights(lat, lon)) {
      const p = this.points.get(this.key(a, b));
      if (!p) return null;
      E += wt * p.elevation;
    }
    return E;
  }

  /** Druck, potentielle Temperatur und absolute Höhe in gegebener Höhe —
   *  zum Festlegen von p0/θ0/z0 am Startpunkt. */
  async diagnoseAt(lat, lon, heightM, mode, tMs) {
    await this.ensureCorners(lat, lon);
    const tt = this.timeWeights(tMs);
    if (!tt) return { error: "Startzeit außerhalb des Datenzeitraums" };

    let P = 0, TH = 0, Z = 0;
    for (const [wt, a, b] of this.bilinearWeights(lat, lon)) {
      const pt = this.points.get(this.key(a, b));
      if (!pt) return { error: "Datenlücke im Gitter" };
      const hTarget = mode === "amsl" ? heightM - pt.elevation : heightM;
      const br = heightBracket(pt.hAgl, hTarget);
      if (br.error) return br;
      Z += wt * (pt.elevation + Math.max(hTarget, pt.hAgl[0]));
      if (pt.p) {
        const p0 = levelValueAtT(pt.p[br.k0], tt), p1 = levelValueAtT(pt.p[br.k1], tt);
        // Druck logarithmisch in der Höhe interpolieren.
        P += wt * Math.exp(Math.log(p0) + br.hw * (Math.log(p1) - Math.log(p0)));
        if (pt.T) {
          const th0 = theta(levelValueAtT(pt.T[br.k0], tt), p0);
          const th1 = theta(levelValueAtT(pt.T[br.k1], tt), p1);
          TH += wt * (th0 + br.hw * (th1 - th0));
        }
      }
    }
    return { p: P || null, theta: TH || null, zAmsl: Z };
  }
}

/** Zielfläche in einer Gitterpunkt-Säule finden und u/v (und w) dort
 *  interpolieren. Immer komponentenweise, zeitlich linear je Level. */
export function resolveOnTarget(pt, target, tt) {
  let br;
  if (target.type === "height" || target.type === "z3d") {
    const hTarget = target.type === "z3d" || target.mode === "amsl"
      ? target.value - pt.elevation
      : target.value;
    br = heightBracket(pt.hAgl, hTarget);
    if (br.error) return br;
  } else if (target.type === "pressure") {
    br = pressureBracket(pt, target.value, tt);
  } else if (target.type === "theta") {
    br = thetaBracket(pt, target.value, tt);
  } else {
    return { error: `Unbekannte Zielfläche: ${target.type}` };
  }
  if (br.error) return br;

  const { k0, k1, hw } = br;
  const u0 = levelValueAtT(pt.u[k0], tt), u1 = levelValueAtT(pt.u[k1], tt);
  const v0 = levelValueAtT(pt.v[k0], tt), v1 = levelValueAtT(pt.v[k1], tt);
  const out = {
    u: u0 + hw * (u1 - u0),
    v: v0 + hw * (v1 - v0),
    hAgl: pt.hAgl[k0] + hw * (pt.hAgl[k1] - pt.hAgl[k0]),
    k0, k1, hw, // fürs Debug-Protokoll
  };
  if (pt.w) {
    const w0 = levelValueAtT(pt.w[k0], tt), w1 = levelValueAtT(pt.w[k1], tt);
    out.w = w0 + hw * (w1 - w0);
  }
  const lin = (arr) => {
    const a = levelValueAtT(arr[k0], tt), b = levelValueAtT(arr[k1], tt);
    return a + hw * (b - a);
  };
  if (pt.p) {
    // Druck logarithmisch in der Höhe interpolieren.
    const p0 = levelValueAtT(pt.p[k0], tt), p1 = levelValueAtT(pt.p[k1], tt);
    out.p = Math.exp(Math.log(p0) + hw * (Math.log(p1) - Math.log(p0)));
  }
  if (pt.T) out.tK = lin(pt.T);
  if (pt.q) out.q = lin(pt.q);
  if (pt.rh) out.rh = lin(pt.rh);
  if (pt.clc) out.clc = lin(pt.clc);
  return out;
}

/** Höhen-Bracket; unterhalb des untersten Levels (~10 m) wird auf dieses
 *  geklammert. */
function heightBracket(hAgl, hTarget) {
  if (!Number.isFinite(hTarget)) return { error: "Ungültige Zielhöhe (Datenlücke)" };
  const L = hAgl.length;
  let k1 = 0;
  while (k1 < L && hAgl[k1] < hTarget) k1++;
  if (k1 >= L) return { error: "Oberhalb des geladenen Höhenfensters" };
  const k0 = Math.max(0, k1 - 1);
  const hw = k1 === k0 || hTarget <= hAgl[k0] ? 0 : (hTarget - hAgl[k0]) / (hAgl[k1] - hAgl[k0]);
  return { k0, k1, hw };
}

/** Isobare Fläche: p fällt monoton mit der Höhe; Interpolation in ln(p). */
function pressureBracket(pt, pTarget, tt) {
  const L = pt.hAgl.length;
  const pBottom = levelValueAtT(pt.p[0], tt);
  if (pTarget > pBottom) return { error: "Druckfläche schneidet das Gelände" };
  for (let k = 1; k < L; k++) {
    const pk = levelValueAtT(pt.p[k], tt);
    if (pk <= pTarget) {
      const pPrev = levelValueAtT(pt.p[k - 1], tt);
      const hw = (Math.log(pTarget) - Math.log(pPrev)) / (Math.log(pk) - Math.log(pPrev));
      return { k0: k - 1, k1: k, hw };
    }
  }
  return { error: "Druckfläche oberhalb des geladenen Höhenfensters" };
}

/** Isentrope Fläche: erster θ-Durchgang von unten (θ kann in labilen
 *  Schichten nicht-monoton sein). */
function thetaBracket(pt, thTarget, tt) {
  const L = pt.hAgl.length;
  let thPrev = theta(levelValueAtT(pt.T[0], tt), levelValueAtT(pt.p[0], tt));
  if (thTarget < thPrev) {
    // Zwei Ursachen, hier nicht unterscheidbar: stabil geschichtet liegt die
    // Isentrope wirklich im Gelände; in durchmischter Grenzschicht liegt die
    // Boden-θ superadiabatisch über der Ziel-θ und die Fläche ist nicht
    // eindeutig definiert.
    return { error: "Boden-θ über Ziel-θ: Isentrope im Gelände oder Grenzschicht durchmischt" };
  }
  for (let k = 1; k < L; k++) {
    const th = theta(levelValueAtT(pt.T[k], tt), levelValueAtT(pt.p[k], tt));
    if ((thPrev <= thTarget && thTarget <= th) || (th <= thTarget && thTarget <= thPrev)) {
      const hw = th === thPrev ? 0 : (thTarget - thPrev) / (th - thPrev);
      return { k0: k - 1, k1: k, hw };
    }
    thPrev = th;
  }
  return { error: "Isentrope oberhalb des geladenen Höhenfensters" };
}

export function theta(tK, pHpa) {
  return tK * Math.pow(1000 / pHpa, KAPPA);
}

/** Taupunkt (°C) über Wasser via Magnus, primär aus spezifischer Feuchte
 *  und Druck (Dampfdruck e = q·p / (0.622 + 0.378·q)); Fallback aus RH+T.
 *  Bewusst nicht die dew_point-Variable der API (Eis-Sättigung). */
export function dewpointC(qKgKg, pHpa, tC, rhPct) {
  let ePa = null;
  if (Number.isFinite(qKgKg) && qKgKg > 0 && Number.isFinite(pHpa) && pHpa > 0) {
    ePa = (qKgKg * pHpa * 100) / (0.622 + 0.378 * qKgKg);
  } else if (Number.isFinite(rhPct) && rhPct > 0 && Number.isFinite(tC)) {
    const esPa = 611.2 * Math.exp((17.62 * tC) / (243.12 + tC));
    ePa = (rhPct / 100) * esPa;
  }
  if (!ePa || ePa <= 0) return null;
  const ln = Math.log(ePa / 611.2);
  return (243.12 * ln) / (17.62 - ln);
}

/** Relative Feuchte (%) über Wasser via Magnus aus q, p und T. */
export function relativeHumidityPct(qKgKg, pHpa, tC) {
  if (!(Number.isFinite(qKgKg) && qKgKg >= 0 && Number.isFinite(pHpa) && pHpa > 0 && Number.isFinite(tC))) {
    return null;
  }
  const ePa = (qKgKg * pHpa * 100) / (0.622 + 0.378 * qKgKg);
  const esPa = 611.2 * Math.exp((17.62 * tC) / (243.12 + tC));
  if (!(ePa > 0) || !(esPa > 0)) return null;
  return Math.min(100, Math.max(0, (100 * ePa) / esPa));
}

function levelValueAtT(arr, { ti, tw }) {
  return arr[ti] + tw * (arr[ti + 1] - arr[ti]);
}

function toArray(src, T, factor, offset = 0) {
  const out = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    out[t] = src?.[t] == null ? NaN : src[t] * factor + offset;
  }
  return out;
}

function unitFactor(unit) {
  if (unit === "km/h") return KMH_TO_MS;
  if (unit === "cm/s") return 0.01;
  return 1; // m/s oder unbekannt
}

function firstFinite(arr) {
  if (!arr) return null;
  for (const x of arr) if (x != null && Number.isFinite(x)) return x;
  return null;
}

function round5(x) {
  return Math.round(x * 1e5) / 1e5;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
