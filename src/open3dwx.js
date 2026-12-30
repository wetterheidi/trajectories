/**
 * „In 3DWx abfahren“: die berechneten Trajektorien an 3DWx übergeben, dort fährt
 * man sie aus dem Ballonkorb ab (Mitfahrt, 3DWx src/handoff.js und src/ride.js).
 *
 * 3DWx hat ein eigenes Pförtner-Häkchen (3dwx). Wer es nicht hat, landete im neuen
 * Tab auf der Sperrseite, auch mit dem Häkchen cockpit. Deshalb wird vor dem Öffnen
 * geprüft: Das Favicon von 3DWx liegt hinter dem Pförtner und lädt nur mit Zugriff.
 * Erst beim Klick, denn eine erlaubte Prüfung zählt dort als Besuch.
 *
 * Übergabe per postMessage: 3DWx meldet sich beim öffnenden Fenster, sobald es
 * bereit ist, und bekommt dann die Bahnen als GeoJSON. Das hält auch, wenn dazwischen die
 * Anmeldung kommt, und nichts läuft über Server oder Adresszeile.
 */

/** Adresse von 3DWx; für Tests lokal: VITE_3DWX_URL=http://localhost:5199 npm run dev */
const URL_3DWX = import.meta.env?.VITE_3DWX_URL ?? "https://3dwx.wetterheidi.de";
const ORIGIN = new URL(URL_3DWX).origin;
const PROBE_MS = 5000;

/** Nur dort, wo 3DWx die Bahnen annimmt und das Login gilt (nicht vps.mah.priv.at). */
export const has3dwx = () => location.hostname.endsWith(".wetterheidi.de") || Boolean(import.meta.env?.DEV);

/** Lädt das geschützte Favicon? */
function probe() {
  return new Promise((resolve) => {
    const img = new Image();
    const done = (ok) => { clearTimeout(timer); resolve(ok); };
    const timer = setTimeout(() => done(false), PROBE_MS);
    img.onload = () => done(true);
    img.onerror = () => done(false);
    img.src = `${URL_3DWX}/favicon.svg?zugriff=${Date.now()}`; // nie aus dem Zwischenspeicher
  });
}

/**
 * Zugriff auf 3DWx: "ok", "login" (Sitzung abgelaufen, 3DWx fragt selbst nach der
 * Anmeldung), "denied" (angemeldet, aber nicht freigeschaltet) oder "offline".
 */
async function access() {
  if (await probe()) return "ok";
  // Dem Bild sieht man den Grund nicht an. Die eigene Seite hängt an derselben Sitzung.
  try {
    const r = await fetch(location.pathname, { method: "HEAD", redirect: "manual", cache: "no-store" });
    return r.type === "opaqueredirect" || r.status === 401 ? "login" : "denied";
  } catch {
    return "offline";
  }
}

const MESSAGES = {
  denied: "3DWx ist für dich nicht freigeschaltet oder gerade nicht erreichbar. Zugriff gibt es bei Heidi (Häkchen „3dwx“). Die Trajektorien kannst du hier weiter nutzen und herunterladen.",
  offline: "3DWx ist gerade nicht erreichbar.",
  blocked: "Der Browser hat das neue Fenster blockiert. Bitte noch einmal klicken oder Pop-ups für diese Seite erlauben.",
};

let win = null;
let payload = null;
let cleared = false; // Zugriff schon geprüft, nur das Fenster war blockiert

function onMessage(e) {
  if (!win || e.source !== win || e.origin !== ORIGIN || e.data?.type !== "3dwx-ready" || !payload) return;
  win.postMessage({ type: "3dwx-ride", ...payload }, ORIGIN);
}

/**
 * @param data {geojson: object, index: number} Bahnen und welche davon zuerst
 * @returns Fehlertext für die Anzeige oder null
 */
export async function open3dwx(data) {
  if (!cleared) {
    const a = await access();
    if (MESSAGES[a]) return MESSAGES[a];
  }
  payload = data;
  win = window.open(`${URL_3DWX}/?mitfahrt=1`, "3dwx-mitfahrt");
  cleared = !win;
  if (!win) return MESSAGES.blocked;
  win.focus();
  window.addEventListener("message", onMessage); // derselbe Handler, bleibt einmalig
  return null;
}
