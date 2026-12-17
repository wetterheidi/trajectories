// Gemeinsame Helfer für den Export von Spuren als GeoJSON/GPX/KML -- genutzt
// von der Vorhersageseite (src/app.js) und vom Hindcast (src/diagnose/export.js).
// Rein, ohne DOM außer saveBlob, damit die Builder in Node testbar bleiben.

export function xmlEsc(s) {
  return String(s).replace(/[<>&'"]/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
}

/** #rrggbb → KML-Farbe aabbggrr (voll deckend). */
export function kmlColor(hex) {
  const h = hex.replace("#", "");
  return `ff${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toLowerCase();
}

/** Nächster der 16 Garmin-Standardfarbnamen zu #rrggbb (für gpxx:DisplayColor,
 *  das nur benannte Farben kennt). Der exakte Hex steckt in gpx_style:color. */
export function gpxNamedColor(hex) {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const palette = [
    ["Black", 0, 0, 0], ["DarkRed", 139, 0, 0], ["DarkGreen", 0, 100, 0],
    ["DarkYellow", 139, 139, 0], ["DarkBlue", 0, 0, 139], ["DarkMagenta", 139, 0, 139],
    ["DarkCyan", 0, 139, 139], ["LightGray", 211, 211, 211], ["DarkGray", 105, 105, 105],
    ["Red", 255, 0, 0], ["Green", 0, 255, 0], ["Yellow", 255, 255, 0],
    ["Blue", 0, 0, 255], ["Magenta", 255, 0, 255], ["Cyan", 0, 255, 255], ["White", 255, 255, 255],
  ];
  let best = "DarkGray", bestD = Infinity;
  for (const [name, pr, pg, pb] of palette) {
    const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (d < bestD) { bestD = d; best = name; }
  }
  return best;
}

/** Kopf eines GPX-1.1-Dokuments mit gpx_style- und Garmin-Namensräumen. */
export function gpxHeader(name, timeIso) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Windtrajektorien"' +
      ' xmlns="http://www.topografix.com/GPX/1/1"' +
      ' xmlns:gpx_style="http://www.topografix.com/GPX/gpx_style/0/2"' +
      ' xmlns:gpxx="http://www.garmin.com/xmlschemas/GpxExtensions/v3">',
    `  <metadata><name>${xmlEsc(name)}</name><time>${timeIso}</time></metadata>`,
  ];
}

/** Farb-Extensions eines <trk> (exakter Hex + nächster Garmin-Name). */
export function gpxTrackColor(hex) {
  return [
    "    <extensions>",
    `      <gpx_style:line><gpx_style:color>${hex.replace("#", "").toLowerCase()}</gpx_style:color></gpx_style:line>`,
    `      <gpxx:TrackExtension><gpxx:DisplayColor>${gpxNamedColor(hex)}</gpxx:DisplayColor></gpxx:TrackExtension>`,
    "    </extensions>",
  ];
}

/** KML-Koordinatenstring; fehlende Höhen (z == null) mit dem nächstbekannten
 *  Wert gefüllt, damit im absoluten Modus kein Ausreißer auf Meereshöhe
 *  entsteht. Liefert auch, ob überhaupt Höhen vorhanden sind. */
export function kmlCoords(pts) {
  const has3d = pts.some((p) => Number.isFinite(p.z));
  const zFill = pts.map((p) => p.z);
  for (let i = 1; i < zFill.length; i++) if (!Number.isFinite(zFill[i])) zFill[i] = zFill[i - 1];
  for (let i = zFill.length - 2; i >= 0; i--) if (!Number.isFinite(zFill[i])) zFill[i] = zFill[i + 1];
  const coords = pts
    .map((p, i) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)},${Number.isFinite(zFill[i]) ? Math.round(zFill[i]) : 0}`)
    .join(" ");
  return { coords, has3d };
}

/** Text als Datei herunterladen (Browser). */
export function saveBlob(text, type, filename) {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
