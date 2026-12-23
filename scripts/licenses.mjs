// Lizenzhinweise der mitgelieferten Bibliotheken als Seite lizenzen.html.
// Entsteht bei jedem Build (und im Dev-Server) aus package-lock.json und den
// Lizenzdateien in node_modules, veraltet also nicht mit neuen Versionen.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

// Direkt von unpkg.com geladen, nicht aus node_modules (s. index.html).
const CDN = [
  ["Leaflet", "BSD-2-Clause", "https://github.com/Leaflet/Leaflet/blob/main/LICENSE"],
  ["Leaflet-Geoman Free", "MIT", "https://github.com/geoman-io/leaflet-geoman/blob/develop/LICENSE"],
];
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function licenseFiles(dir) {
  return [dir, join(dir, "dist")].filter(existsSync).flatMap((d) => readdirSync(d, { withFileTypes: true })
    .filter((f) => f.isFile() && /^(licen[sc]e|copying|notice|copyrightnotice)/i.test(f.name))
    .map((f) => readFileSync(join(d, f.name), "utf8").trim()));
}

/** Alle Laufzeit-Abhängigkeiten (ohne Build-Werkzeuge und eigene Pakete). */
export function listPackages(root) {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  return Object.entries(lock.packages)
    .filter(([path, p]) => path.startsWith("node_modules/") && !p.dev && !p.link && existsSync(join(root, path)))
    .map(([path]) => {
      const dir = join(root, path), pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
      const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
      const url = [pkg.homepage, repo?.replace(/^git\+/, "").replace(/\.git$/, "")].find((u) => /^https?:/.test(u ?? ""));
      return { name: pkg.name, version: pkg.version, license: pkg.license, author: author?.replace(/\s*<[^>]*>/, ""),
        url, texts: [...new Set(licenseFiles(dir))] };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function licensesHtml(root) {
  const link = (url) => (url ? `<a href="${esc(url)}">${esc(url)}</a>` : "");
  const packages = listPackages(root).map((p) => `<h2>${esc(p.name)} ${esc(p.version)}</h2>
<p>Lizenz: ${esc(p.license)}${p.author ? ` · ${esc(p.author)}` : ""}<br>${link(p.url)}</p>
${p.texts.length ? p.texts.map((t) => `<pre>${esc(t)}</pre>`).join("\n")
    : "<p>Das Paket enthält keine eigene Lizenzdatei; der Wortlaut der Apache-2.0- und der MIT-Lizenz steht bei „cesium“.</p>"}`);
  return `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lizenzhinweise – Windtrajektorien</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem}
pre{white-space:pre-wrap;font-size:12px;border-left:3px solid #999;padding-left:1rem}h2{margin-top:2rem;font-size:1.1rem}</style>
</head><body>
<h1>Lizenzhinweise</h1>
<p>Diese Anwendung verwendet die folgenden Bibliotheken. Die Lizenzen gelten für die Bibliotheken, nicht für die Anwendung selbst.</p>
<h2>Von unpkg.com geladen</h2>
<ul>${CDN.map(([n, l, u]) => `<li>${n}: ${l}, ${link(u)}</li>`).join("")}</ul>
${packages.join("\n")}
</body></html>
`;
}

/** Vite-Plugin: legt lizenzen.html in den Build und liefert sie im Dev-Server. */
export function licensesPlugin(root) {
  return {
    name: "lizenzen",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!/\/lizenzen\.html(\?|$)/.test(req.url)) return next();
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(licensesHtml(root));
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "lizenzen.html", source: licensesHtml(root) });
    },
  };
}
