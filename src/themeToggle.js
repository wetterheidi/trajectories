// Tag/Nacht mit den wetterheidi-Grundwerten (meteokit/theme.css).
//
// Allein: eigener Schalter im Kopf des Bedienfelds, Wahl gemerkt
// (localStorage "trajectories-theme", Vorgabe Tag – gesetzt schon früh in index.html).
// Eingebettet in die cockpit-Hülle bestimmt die Hülle den Modus; der
// eigene Schalter ist dann ausgeblendet und es wird nichts gespeichert.
// Die Diagramme zeichnen sich bei einem Wechsel selbst neu (onThemeChange).
import "meteokit/theme.css";
import { bindTheme } from "meteokit/theme";

const STORAGE_KEY = "trajectories-theme";

export function initThemeToggle(button) {
  const html = document.documentElement;
  const get = () => (html.dataset.whTheme === "dark" ? "dark" : "light");
  const label = () => {
    if (!button) return;
    const dark = get() === "dark";
    button.textContent = dark ? "☀️" : "🌙";
    button.title = dark ? "Tagmodus" : "Nachtmodus";
  };
  const apply = (mode, save = false) => {
    html.dataset.whTheme = mode === "dark" ? "dark" : "light";
    label();
    if (save) {
      try { localStorage.setItem(STORAGE_KEY, get()); } catch { /* egal */ }
    }
  };
  label();
  button?.addEventListener("click", () => apply(get() === "dark" ? "light" : "dark", true));
  if (location.hostname === "cockpit.wetterheidi.de") {
    bindTheme({ get, set: (mode) => apply(mode), watch: [], toggle: button });
  }
}
