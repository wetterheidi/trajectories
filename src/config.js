import {
  API_BASE as KIT_API_BASE,
  SURFACE_API_BASE,
} from "meteokit/config";

// Modelllevel-Hosts in Prioritätsreihenfolge (Umschaltung: meteokit/apifetch):
// open-meteo.wetterheidi.de (CORS offen, auch im Dev-Betrieb direkt). Michaels
// frühere Instanz open-meteo.mah.priv.at war bis 2026-12 Fallback (samt
// Dev-Proxy) und ist abgeschaltet; ein neuer Ausweich-Host käme hier dazu.
export const API_BASE = KIT_API_BASE;
export const API_BASES = [API_BASE];
// DEM90-Geländehöhe: neuer Server (DEM90 seit 2026-09-27), dann die
// öffentliche Instanz; fetchJsonWithFallback überspringt unbrauchbare
// Antworten wie `{"elevation":[nan]}`.
export const ELEVATION_API_BASES = [API_BASE, SURFACE_API_BASE];

/** FastAPI trajectories service (GeoJSON). Used when „API abrufen“ is checked.
 *  Seit 2026-09 primär auf trajectory.wetterheidi.de (CORS offen, auch für
 *  localhost), Michaels Instanz nur noch als Fallback (meteokit/apifetch). */
export const TRAJECTORY_API = "https://trajectory.wetterheidi.de";
export const TRAJECTORY_API_FALLBACK = "https://trajectory.mah.priv.at";
export const TRAJECTORY_API_BASES = [TRAJECTORY_API, TRAJECTORY_API_FALLBACK];

// Levelzählung der API: N=1 oberstes, N=nLevels unterstes Modelllevel (~10 m AGL).
export const MODELS = {
  icon_d2: {
    apiModel: "icon_d2",
    dataset: "dwd_icon_d2",
    label: "ICON-D2 (~2,2 km)",
    grid: 0.02,
    gridMeters: 2200,
    nLevels: 65,
    bbox: { latMin: 43.18, latMax: 58.08, lonMin: -3.94, lonMax: 20.34 },
    // Reale DWD-Vorhersagereichweite; begrenzt den Zeitschieber im
    // clientseitigen Rechenmodus (s. maxDurationH() in app.js).
    maxForecastH: 48,
    // Einzelläufe (src/modelruns.js): Abstand und längste Reichweite.
    runStepH: 3,
    maxRunH: 48,
  },
  icon_eu: {
    apiModel: "icon_eu",
    dataset: "dwd_icon_eu",
    label: "ICON-EU (~6,5 km)",
    grid: 0.0625,
    gridMeters: 6500,
    nLevels: 74,
    bbox: { latMin: 29.5, latMax: 70.5, lonMin: -23.5, lonMax: 62.5 },
    maxForecastH: 120,
    runStepH: 3,
    maxRunH: 120,
  },
  // Open-Meteo regridded das icosaedrische ICON-Global-Gitter (~13 km) auf
  // ein reguläres 0,125°-Raster (wie meteokit/config). bbox global -- an der
  // Datumsgrenze endet eine Trajektorie wie sonst am Modellrand.
  icon_global: {
    apiModel: "icon_global",
    dataset: "dwd_icon",
    label: "ICON Global (~13 km)",
    grid: 0.125,
    gridMeters: 13915,
    nLevels: 120,
    bbox: { latMin: -90, latMax: 90, lonMin: -180, lonMax: 180 },
    // 00/12-UTC-Läufe rechnen 180 h, 06/18 UTC nur 120 h; Open-Meteo füllt
    // mit dem vorigen langen Lauf auf -- ab jedem Lauf sind so 174 h sicher.
    maxForecastH: 174,
    runStepH: 6,
    maxRunH: 180,
  },
  // Vergleichsmodelle auf Druckflächen aus Open-Meteos öffentlichem S3-Bucket
  // (source: "s3", Rechenweg src/s3field.js). Nur Browser-Rechnung: keine
  // Trajektorien-API, keine Einzelläufe, kein GRAMET (alle drei brauchen den
  // Modelllevel-Server). near = Schichten über Grund (h in m), darüber gelten
  // die Druckflächen (hPa) auf ihrer geopotenziellen Höhe.
  ecmwf_ifs025: {
    source: "s3",
    apiModel: "ecmwf_ifs025",
    dataset: "ecmwf_ifs025",
    label: "ECMWF IFS (0,25°)",
    grid: 0.25,
    gridMeters: 25000,
    bbox: { latMin: -89.75, latMax: 89.75, lonMin: -180, lonMax: 180 },
    // 06/18-UTC-Läufe rechnen nur 144 h; so weit reicht jeder Lauf.
    maxForecastH: 144,
    stepSec: 10800,
    unit: [2, 29], // Zeilen × Spalten je Abruf, Vielfaches der Datei-Chunks
    levels: [1000, 925, 850, 700, 600, 500, 400, 300, 250, 200],
    cloud: false, // keine Bewölkung auf Druckflächen
    w: true,
    near: [
      { h: 10, wind: "10m", t: "temperature_2m", rh: "relative_humidity_2m" },
      { h: 100, wind: "100m" },
    ],
  },
  arome_france: {
    source: "s3",
    apiModel: "meteofrance_arome_france0025",
    dataset: "meteofrance_arome_france0025",
    label: "AROME France (0,025°)",
    grid: 0.025,
    gridMeters: 2500,
    // Gitter 37,5–55,4° N, 12° W–16° O; Rand eine Zelle innen, damit alle vier
    // Ecken existieren. Daten gibt es nur in einem Teil davon (geprüft
    // 2026-12-23): bei 48° N von 10,2° W bis 14,2° O, südlich davon weniger.
    region: { lat0: 37.5, lon0: -12, nLat: 717, nLon: 1121 },
    bbox: { latMin: 37.5, latMax: 55.37, lonMin: -12, lonMax: 15.97 },
    maxForecastH: 51,
    stepSec: 3600,
    // Eine Datei je Termin und Lauf (data_spatial), Kacheln 32 x 32 Punkte;
    // 2 x 8 davon sind zusammen nur ~15 kB und kommen mit einer Anfrage.
    spatial: { runEverySec: 10800 },
    unit: [64, 256],
    hsurfUnit: [40, 200],
    levels: [1000, 950, 925, 900, 850, 800, 750, 700, 650, 600, 550, 500, 450, 400, 350, 300, 275, 250, 225, 200],
    cloud: false,
    w: false, // kein Vertikalwind im Datensatz -> kein „Modell-w (3D)“
    near: [
      { h: 10, wind: "10m", t: "temperature_2m", rh: "relative_humidity_2m" },
      { h: 20, wind: "20m", t: "temperature_20m" },
      { h: 50, wind: "50m", t: "temperature_50m" },
      { h: 100, wind: "100m", t: "temperature_100m" },
      { h: 150, wind: "150m", t: "temperature_150m" },
      { h: 200, wind: "200m", t: "temperature_200m" },
    ],
  },
  gfs025: {
    source: "s3",
    apiModel: "gfs025",
    dataset: "ncep_gfs025",
    label: "GFS (0,25°)",
    grid: 0.25,
    gridMeters: 25000,
    bbox: { latMin: -89.75, latMax: 89.75, lonMin: -180, lonMax: 180 },
    maxForecastH: 240, // stündlich bis 120 h, danach 3-stündlich (interpoliert)
    stepSec: 3600,
    unit: [2, 12],
    levels: [1000, 975, 950, 925, 900, 875, 850, 825, 800, 775, 750, 725, 700, 675, 650, 625, 600,
      575, 550, 525, 500, 475, 450, 425, 400, 375, 350, 325, 300, 275, 250, 225, 200],
    cloud: true,
    w: true,
    near: [
      // Bodennahe Felder führt Open-Meteo beim GFS im 0,117°-Datensatz.
      { h: 10, wind: "10m", t: "temperature_2m", rh: "relative_humidity_2m",
        ds: { name: "ncep_gfs013", lat0: -89.912125, dLat: 179.82425 / 1535, dLon: 0.1171875, nLat: 1536, nLon: 3072, unit: [2, 12] } },
      { h: 80, wind: "80m", t: "temperature_80m" },
      { h: 100, wind: "100m", t: "temperature_100m" },
    ],
  },
};

export const isS3Model = (modelKey) => MODELS[modelKey]?.source === "s3";

// CVD-validierte Farb-Slots für helle Kartenhintergründe. Eine Höhe behält
// ihren Slot, solange sie in der Liste ist (Farbe folgt der Höhe, nie dem
// Listenplatz — Hinzufügen/Entfernen färbt die übrigen nicht um). Maximal
// 8 Höhen gleichzeitig.
export const SERIES_COLORS = [
  "#2a78d6", "#008300", "#e87ba4", "#eda100",
  "#1baf7a", "#eb6834", "#4a3aa7", "#e34948",
];

export const DEFAULT_HEIGHTS = [500, 1500, 3000];
export const HEIGHT_MIN = 10;
export const HEIGHT_MAX = 10000;

// Zeitmarken-Abstände (Minuten) für die Punktmarkierungen.
export const MARKER_INTERVALS = [10, 30, 60, 180, 360];

// Methodenvergleich: Farbe je Berechnungsart (die ersten vier Palette-Slots
// sind auch paarweise CVD-validiert), Strichlierung als Zweitkodierung.
export const METHODS = [
  { key: "height", label: "konstante Höhe", color: "#2a78d6", dash: null },
  { key: "pressure", label: "isobar", color: "#008300", dash: "8 6" },
  { key: "theta", label: "isentrop", color: "#e87ba4", dash: "12 4 3 4" },
  { key: "z3d", label: "Modell-w (3D)", color: "#eda100", dash: "2 6" },
];
