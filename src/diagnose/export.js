// Export eines Hindcast-Ergebnisses als GeoJSON, GPX oder KML -- damit die
// berechneten Modellspuren samt GPS-Track später ohne neue Rechnung auf einer
// Karte angezeigt werden können (Vorhersageseite „Eigene GPX-Tracks“, Google
// Earth, geojson.io, uMap, QGIS …). Reine Funktionen, in Node testbar.
//
// Eingabe (aus state.results in app.js zusammengestellt):
//   { trackName, gps: [{lat, lon, z, tMs}],
//     series: [{ key, label, color, dash, source, points, wind, status,
//                reason, belowShare, stats }] }
// points[i] gehört zum selben Zeitpunkt wie gps[i] (bei Abbruch kürzer),
// wind[i] = {spd, dir} oder null ist der Modellwind am GPS-Ort.

import { xmlEsc, kmlColor, gpxHeader, gpxTrackColor, kmlCoords } from "../geoexport.js";
import { dist, obsVel } from "./track.js";

export const GPS_EXPORT_COLOR = "#1f2933";

const iso = (ms) => new Date(ms).toISOString();
const rd5 = (x) => Math.round(x * 1e5) / 1e5;
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const r0 = (x) => (Number.isFinite(x) ? Math.round(x) : null);
const coord = (p) => (Number.isFinite(p.z) ? [rd5(p.lon), rd5(p.lat), Math.round(p.z)] : [rd5(p.lon), rd5(p.lat)]);

function gpsLabel(trackName) {
  return trackName ? `GPS-Track ${trackName}` : "GPS-Track";
}

/** Name einer Modellspur mit Ablage am Ende (in km, wie in der Datei). */
function seriesName(s) {
  const end = s.stats?.endSep;
  const tail = Number.isFinite(end) ? ` · Ablage Ende ${(end / 1000).toFixed(1)} km` : "";
  const cut = s.status && s.status !== "ok" ? " · abgebrochen" : "";
  return `Modellspur ${s.label}${tail}${cut}`;
}

export function buildHindcastGeoJSON({ trackName, gps, series }) {
  const features = [];
  const obs = gps.map((_, i) => obsVel(gps, i));
  features.push({
    type: "Feature",
    geometry: { type: "LineString", coordinates: gps.map(coord) },
    properties: {
      kind: "gps_track",
      label: gpsLabel(trackName),
      start_time: iso(gps[0].tMs),
      end_time: iso(gps.at(-1).tMs),
      color: GPS_EXPORT_COLOR,
      stroke: GPS_EXPORT_COLOR,
      "stroke-width": 3,
      times: gps.map((p) => iso(p.tMs)),
      ground_speed_ms: obs.map((o) => (o ? r1(o.spd) : null)),
      course_deg: obs.map((o) => (o ? r0(o.dir) : null)),
    },
  });
  for (const s of series) {
    const st = s.stats || {};
    const pts = s.points;
    features.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: pts.map(coord) },
      properties: {
        kind: "model_track",
        series: s.key,
        label: s.label,
        source: s.source,
        start_time: iso(pts[0].tMs),
        end_time: iso(pts.at(-1).tMs),
        status: s.status,
        stop_reason: s.reason ?? null,
        below_model_ground_share: Math.round((s.belowShare || 0) * 1000) / 1000,
        end_separation_m: r0(st.endSep),
        mean_separation_m: r0(st.meanSep),
        max_separation_m: r0(st.maxSep),
        wind_vector_rmse_ms: r1(st.rmseVec),
        wind_speed_bias_ms: r1(st.biasSpd),
        mean_abs_direction_error_deg: r0(st.meanAbsDir),
        color: s.color,
        stroke: s.color,
        "stroke-width": 3,
        "stroke-dasharray": s.dash,
        times: pts.map((p) => iso(p.tMs)),
        separation_m: pts.map((p, i) => r0(dist(gps[i].lat, gps[i].lon, p.lat, p.lon))),
        // Modellwind am GPS-Ort (nicht an der Modellspur), Richtung = wohin er treibt.
        wind_at_gps_speed_ms: gps.map((_, i) => (s.wind[i] ? r1(s.wind[i].spd) : null)),
        wind_at_gps_drift_deg: gps.map((_, i) => (s.wind[i] ? r0(s.wind[i].dir) : null)),
      },
    });
    const end = pts.at(-1);
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: coord(end) },
      properties: {
        kind: "model_end",
        series: s.key,
        label: `${s.label}: Ende`,
        time: iso(end.tMs),
        color: s.color,
        "marker-color": s.color,
      },
    });
  }
  return { type: "FeatureCollection", features };
}

function gpxTrk(out, name, color, pts) {
  out.push("  <trk>");
  out.push(`    <name>${xmlEsc(name)}</name>`);
  out.push(...gpxTrackColor(color));
  out.push("    <trkseg>");
  for (const p of pts) {
    const ele = Number.isFinite(p.z) ? `<ele>${Math.round(p.z)}</ele>` : "";
    out.push(`      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">${ele}<time>${iso(p.tMs)}</time></trkpt>`);
  }
  out.push("    </trkseg>");
  out.push("  </trk>");
}

/** GPX 1.1 -- GPS-Track und jede Modellspur als eigener <trk> mit Farbe. */
export function buildHindcastGPX({ trackName, gps, series }) {
  const out = gpxHeader(`Hindcast ${trackName || ""}`.trim(), iso(gps[0].tMs));
  gpxTrk(out, gpsLabel(trackName), GPS_EXPORT_COLOR, gps);
  for (const s of series) gpxTrk(out, seriesName(s), s.color, s.points);
  out.push("</gpx>");
  return out.join("\n");
}

/** KML -- GPS-Track und Modellspuren als Placemarks, Höhen absolut (über NN). */
export function buildHindcastKML({ trackName, gps, series }) {
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2">',
    "  <Document>",
    `    <name>${xmlEsc(`Hindcast ${trackName || ""}`.trim())}</name>`,
  ];
  const placemark = (name, color, width, pts) => {
    const { coords, has3d } = kmlCoords(pts);
    out.push("    <Placemark>");
    out.push(`      <name>${xmlEsc(name)}</name>`);
    out.push(`      <TimeSpan><begin>${iso(pts[0].tMs)}</begin><end>${iso(pts.at(-1).tMs)}</end></TimeSpan>`);
    out.push(`      <Style><LineStyle><color>${kmlColor(color)}</color><width>${width}</width></LineStyle></Style>`);
    out.push("      <LineString>");
    out.push(`        <altitudeMode>${has3d ? "absolute" : "clampToGround"}</altitudeMode>`);
    out.push("        <tessellate>1</tessellate>");
    out.push(`        <coordinates>${coords}</coordinates>`);
    out.push("      </LineString>");
    out.push("    </Placemark>");
  };
  placemark(gpsLabel(trackName), GPS_EXPORT_COLOR, 4, gps);
  for (const s of series) placemark(seriesName(s), s.color, 3, s.points);
  out.push("  </Document>", "</kml>");
  return out.join("\n");
}

export const HINDCAST_FORMATS = {
  geojson: { ext: "geojson", type: "application/geo+json", build: (d) => JSON.stringify(buildHindcastGeoJSON(d)) },
  gpx: { ext: "gpx", type: "application/gpx+xml", build: buildHindcastGPX },
  kml: { ext: "kml", type: "application/vnd.google-earth.kml+xml", build: buildHindcastKML },
};
