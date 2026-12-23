// Zugriff auf Open-Meteos öffentlichen S3-Bucket (AWS Open Data, CC BY 4.0):
// dieselben Daten wie die öffentliche API, aber ohne deren Aufruflimits (429).
//
// Aufbau: data/<Datensatz>/<Variable>/chunk_<N>.om, je Datei ein Zeitfenster
// aus `chunk_time_length` Schritten (meta.json), N = floor(Schritt / Länge).
// Eine Datei ist zig bis hunderte MB groß; gelesen werden per HTTP-Range nur
// die Stücke um die Trajektorie.
//
// Daneben gibt es data_spatial/<Datensatz>/<Lauf>/<Termin>.om: ein Termin mit
// allen Größen, in Kacheln zu 32 x 32 Punkten. Für das feine AROME-Gitter ist
// das viel sparsamer (Zeitreihen lägen dort Gitterzeile für Gitterzeile in
// eigenen Stücken). Diese Dateien ändern sich nach dem Lauf nicht mehr.
//
// Das Format dekodiert @openmeteo/file-reader
// (WASM), der hier erst bei Bedarf geladen wird.
//
// Der Bucket liegt in den USA (~0,2 s je Anfrage) und spricht nur HTTP/1.1,
// der Browser hält also höchstens 6 Verbindungen je Host. Deshalb verteilen
// sich die Anfragen auf mehrere gleichwertige Hostnamen desselben Buckets.

export const S3_HOSTS = [
  "https://openmeteo.s3.amazonaws.com",
  "https://openmeteo.s3.us-west-2.amazonaws.com",
  "https://openmeteo.s3.dualstack.us-west-2.amazonaws.com",
  "https://s3.us-west-2.amazonaws.com/openmeteo",
];
const TAIL = 64 * 1024; // Dateiende mit Metadaten und (meist) Chunk-Index
const TAIL_SPATIAL = 384 * 1024; // ebenso, für alle ~150 Größen eines Termins
// Kacheln, zwischen denen weniger liegt, kommen mit einer Anfrage: ein paar kB
// mehr sind billiger als eine weitere Anfrage.
const MERGE_GAP = 32 * 1024;
const TIMEOUT_MS = 20000;
const STORE_MAX_AGE_MS = 10 * 60 * 1000;
const STORE_MAX_BYTES = 100e6;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextHost = 0;

class StaleFileError extends Error {}

/** Abruf mit Wiederholung; jeder Versuch nimmt den nächsten Host. */
async function s3Fetch(path, init, fetchImpl) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(400 * attempt);
    const host = S3_HOSTS[nextHost++ % S3_HOSTS.length];
    try {
      const resp = await fetchImpl(`${host}/${path}`, {
        ...init, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (resp.ok) return { resp, body: init.method === "HEAD" ? null : new Uint8Array(await resp.arrayBuffer()) };
      last = Object.assign(new Error(`Open-Meteo-S3: HTTP ${resp.status}`), { status: resp.status });
      if (resp.status < 500 && resp.status !== 429) break;
    } catch {
      last = new Error("Open-Meteo-S3 nicht erreichbar – bitte erneut versuchen.");
    }
  }
  throw last;
}

/** Byte-Zugriff für den OM-Leser. Dateien werden bei jedem Modelllauf
 *  überschrieben: Ändert sich das ETag, passen die Offsets nicht mehr. */
class RangeBackend {
  constructor(path, fetchImpl) {
    this.path = path;
    this.fetchImpl = fetchImpl;
    this.pieces = new Map(); // geholte Stücke (komprimiert, je wenige KB)
  }

  async open() {
    const { resp } = await s3Fetch(this.path, { method: "HEAD" }, this.fetchImpl);
    this.size = +resp.headers.get("content-length");
    this.etag = resp.headers.get("etag");
    this.tailStart = Math.max(0, this.size - (this.path.startsWith("data_spatial/") ? TAIL_SPATIAL : TAIL));
    this.tail = await this.range(this.tailStart, this.size - this.tailStart);
    return this;
  }

  async range(offset, size) {
    const { resp, body } = await s3Fetch(this.path,
      { headers: { Range: `bytes=${offset}-${offset + size - 1}` } }, this.fetchImpl);
    if (resp.headers.get("etag") !== this.etag) throw new StaleFileError("Datei wurde aktualisiert");
    if (body.length !== size) throw new Error("Open-Meteo-S3: unvollständige Antwort");
    return body;
  }

  async count() { return this.size; }

  async getBytes(offset, size) {
    if (offset >= this.tailStart) {
      return this.tail.slice(offset - this.tailStart, offset - this.tailStart + size);
    }
    const key = `${offset}|${size}`;
    let p = this.pieces.get(key);
    if (!p) {
      this.pieces.set(key, p = this.range(offset, size));
      p.catch(() => this.pieces.delete(key));
    }
    // Kopie: der Leser darf mit dem Puffer machen, was er will.
    return (await p).slice();
  }

  /** Der Leser dekodiert Stück für Stück und würde sie auch so holen. Hier
   *  meldet er vorab alle an: sofort gleichzeitig starten. */
  async collectPrefetchRanges(ranges) {
    return ranges.map(({ offset, size }) => {
      const p = this.getBytes(offset, size);
      p.catch(() => {}); // der Fehler kommt beim Warten bzw. Dekodieren an
      return async () => { await p; };
    });
  }

  async close() {}
}

/** Offene Dateien und dekodierte Blöcke, gemeinsam für alle Windfelder. */
export class S3Source {
  constructor({ fetchImpl = fetch.bind(globalThis) } = {}) {
    this.fetchImpl = fetchImpl;
    this.files = new Map();
    this.blocks = new Map();
    this.bytes = 0; // dekodierte Blöcke
    this.at = Date.now();
  }

  async file(path) {
    let p = this.files.get(path);
    if (!p) {
      p = (async () => {
        const { OmFileReader } = await import("@openmeteo/file-reader");
        return OmFileReader.create(await new RangeBackend(path, this.fetchImpl).open());
      })();
      this.files.set(path, p);
      p.catch(() => this.files.delete(path));
    }
    return p;
  }

  /** Eine Größe aus einer Datei mit mehreren (data_spatial). */
  async variable(path, name) {
    const key = `${path}#${name}`;
    let p = this.files.get(key);
    if (!p) {
      p = this.file(path).then((f) => f.getChildByName(name)).then((c) => {
        if (!c) throw new Error(`Open-Meteo-S3: ${name} fehlt`);
        return c;
      });
      this.files.set(key, p);
      p.catch(() => this.files.delete(key));
    }
    return p;
  }

  /** Block einer Datei als Float32Array; ranges = [[start, ende), …] je Dimension,
   *  name = Größe, falls die Datei mehrere enthält.
   *  Gleiche Abrufe laufen nur einmal, Fehlschläge werden nicht gemerkt. */
  read(path, ranges, name = null) {
    const key = `${path}|${name}|${ranges}`;
    let p = this.blocks.get(key);
    if (!p) {
      p = this.readOnce(path, ranges, name).catch((err) => {
        if (!(err instanceof StaleFileError)) throw err;
        this.files.delete(path);
        this.files.delete(`${path}#${name}`);
        return this.readOnce(path, ranges, name);
      });
      this.blocks.set(key, p);
      p.then((a) => { this.bytes += a.byteLength; }, () => this.blocks.delete(key));
    }
    return p;
  }

  async readOnce(path, ranges, name) {
    const [{ OmDataType }, reader] = await Promise.all([import("@openmeteo/file-reader"),
      name ? this.variable(path, name) : this.file(path)]);
    return reader.read({
      type: OmDataType.FloatArray,
      ranges: ranges.map(([start, end]) => ({ start, end })),
      ...(name || path.includes("/static/") ? { ioSizeMerge: BigInt(MERGE_GAP) } : {}),
    });
  }
}

let shared = null;
/** Gemeinsame Quelle; nach 10 min oder bei vielen Blöcken eine frische, damit
 *  neue Modellläufe ankommen und der Speicher begrenzt bleibt. */
export function sharedSource() {
  if (!shared || Date.now() - shared.at > STORE_MAX_AGE_MS || shared.bytes > STORE_MAX_BYTES) {
    shared = new S3Source();
  }
  return shared;
}

/** meta.json eines Datensatzes (Laufzeit, Chunk-Länge). */
export async function fetchS3Meta(dataset, fetchImpl = fetch.bind(globalThis)) {
  const { body } = await s3Fetch(`data/${dataset}/static/meta.json`, {}, fetchImpl);
  return JSON.parse(new TextDecoder().decode(body));
}
