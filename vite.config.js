import { defineConfig } from "vite";
import cesium from "vite-plugin-cesium";
import { fileURLToPath, URL } from "node:url";
import { licensesPlugin } from "./scripts/licenses.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
// Komponentenbibliothek meteokit: eigenes Repo, als `file:`-Abhängigkeit
// eingebunden (s. package.json) -- eine Quelle der Wahrheit für GRAMET & Co.
// npm legt dafür einen Symlink in node_modules an, das Ziel liegt also
// außerhalb des Projekt-Roots (daher `server.fs.allow` unten). Voraussetzung:
// beide Repos nebeneinander ausgecheckt, auch beim VPS-Build.
// Der App-Code importiert ausschließlich über `meteokit/…`.
const meteokit = fileURLToPath(new URL("../meteokit", import.meta.url));

/** vite-plugin-cesium hängt Cesium an jede Seite; die Fensterseite
 *  lädt es selbst und nur für die 3D-Ansicht (src/fenster.js). */
const noCesium = (page) => ({
  name: "no-cesium",
  transformIndexHtml: {
    order: "post",
    handler: (html, ctx) => (ctx.path.endsWith(page)
      ? html.replace(/\s*<(?:link|script)[^>]*\/cesium\/[^>]*>(?:<\/script>)?/gi, "") : html),
  },
});

/** Default base `/` for local `npm run dev` / `npm run build`.
 *  VPS path deploy uses: `npx vite build --base=/trajectories/`
 *  (deploy-vps.sh flattens vite-plugin-cesium’s nested dist/<base>/cesium). */
export default defineConfig({
  base: "/",
  plugins: [cesium(), noCesium("/fenster.html"), licensesPlugin(root)],
  // meteokit ist ein Quellpaket, kein vorgebautes Bundle: Vite würde es sonst
  // mit esbuild vorbündeln, das Vite-eigene Import-Suffixe wie `?inline`
  // (gramet-panel.js lädt so sein CSS) nicht kennt.
  // Der OM-Leser (src/s3source.js) lädt seine WASM-Datei relativ zum eigenen
  // Modul -- vorgebündelt fände er sie im Dev-Betrieb nicht.
  optimizeDeps: { exclude: ["meteokit", "@openmeteo/file-reader", "@openmeteo/file-format-wasm"] },
  // Zwei Seiten aus einem Build: die Vorhersage (index.html) und der
  // Hindcast/die Modellverifikation unter /diagnose/ (gleicher Rechenkern,
  // gleiches Deploy, gleicher Pförtner-Schutz des Vhosts).
  build: {
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        // Fenster des cockpit (GRAMET, Trajektorienverlauf, 3D), s. src/fenster.js
        fenster: fileURLToPath(new URL("./fenster.html", import.meta.url)),
        diagnose: fileURLToPath(new URL("./diagnose/index.html", import.meta.url)),
      },
    },
  },
  // Die Bibliothek liegt außerhalb des Projekt-Roots -- ohne diese Freigabe
  // verweigert der Dev-Server das Ausliefern ihrer Module.
  server: {
    fs: { allow: [root, meteokit] },
  },
});
