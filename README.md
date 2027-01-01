# Windtrajektorien

Webanwendung zur Berechnung und Kartendarstellung von Windtrajektorien
(vorwärts und rückwärts) auf Basis der nativen ICON-Modelllevel (DWD ICON-D2 /
ICON-EU / ICON Global) von
[open-meteo.wetterheidi.de](https://open-meteo.wetterheidi.de). Zum Vergleich
stehen AROME France, ECMWF IFS und GFS auf Druckflächen bereit, siehe
[Vergleichsmodelle](#vergleichsmodelle-arome-ecmwf-und-gfs-s3).

Zwei Seiten aus einem Build:

- **`/` Windtrajektorien**: Vorhersage (Schwerpunkt der App).
- **`/diagnose/` Hindcast / Modellverifikation**: eine gefahrene Strecke (GPX)
  gegen die reine Modellwind-Trajektorie, siehe [Hindcast](#hindcast--modellverifikation-diagnose).

## Start

```bash
npm install
npm run dev        # Entwicklungsserver (Vite)
npm test           # Integrator-, Bodenprüf-, Hindcast-, Modelllauf-, Bodenwetter- und S3-Tests (synthetisch, offline)
npm run test:live  # Live-Test gegen den Server
npm run test:live:s3 # Live-Test AROME/ECMWF/GFS über S3 (einige Minuten; optional: -- gfs025 height)
npm run deploy     # Build → https://trajectories.wetterheidi.de (Pförtner)
npm run deploy:vps # Build → https://vps.mah.priv.at/trajectories/ (Caddy Basic Auth)
```

Die App braucht den Vite-Dev-Server bzw. einen Build: Sie importiert die
Komponentenbibliothek [meteokit](../meteokit) als `file:`-Abhängigkeit
(`meteokit/*`; beide Repos müssen nebeneinander ausgecheckt sein), der Hindcast
zusätzlich Chart.js aus npm, und die **3D-Ansicht** braucht die Cesium-Assets
aus dem Build (lokal: `npm run build` + `npm run preview`).

Deploy:

- `npm run deploy` → https://trajectories.wetterheidi.de (Hetzner, nginx mit
  Pförtner-Login; gilt auch für `/diagnose/`)
- `npm run deploy:vps` → https://vps.mah.priv.at/trajectories/ (Caddy Basic
  Auth, siehe [`deploy/README.md`](deploy/README.md))

Die Trajectories-HTTP-API liegt primär unter `https://trajectory.wetterheidi.de`,
`https://trajectory.mah.priv.at` dient als Fallback.

## Bedienung

Ausführliche Anleitung für Einsteiger:
[`docs/Bedienungsanleitung-Windtrajektorien.docx`](docs/Bedienungsanleitung-Windtrajektorien.docx).
Das Fachdokument zu Daten, Interpolation und Integration:
[`docs/Physik-und-Berechnung-Windtrajektorien.docx`](docs/Physik-und-Berechnung-Windtrajektorien.docx).
Hier die Kurzfassung.

**Startpunkt** (bei Rückwärtsläufen: Zielpunkt) per Rechtsklick auf die Karte,
langem Drücken (~0,5 s, Touch) oder Ziehen des Markers. Ein einfacher Linksklick
setzt bewusst nichts, damit Verschieben und Zoomen den Punkt nicht versehentlich
verstellen. Alternativ das Suchfeld: Ortsnamen (Photon), Dezimalgrad oder MGRS,
mit Verlauf. Andere Apps können den Startpunkt per `?lat=…&lon=…` an der URL
übergeben.

**Modell:** ICON-D2 (48 h), ICON-EU (120 h) oder ICON Global (~174 h), zum
Vergleich AROME France (51 h), ECMWF IFS (144 h) und GFS (240 h). „ℹ“ zeigt den Modelllauf.

### Vergleichsmodelle AROME, ECMWF und GFS (S3)

AROME France (0,025°), ECMWF IFS und GFS (je 0,25°) kommen aus Open-Meteos
öffentlichem S3-Bucket `openmeteo` (AWS Open Data, CC BY 4.0): dieselben Werte wie die öffentliche
API, aber ohne deren Aufruflimits (429), ohne Schlüssel und direkt aus dem
Browser. Gelesen wird per HTTP-Range mit `@openmeteo/file-reader` (WASM, wird
erst bei Bedarf geladen). Die Version ist fest eingetragen: ab `0.1.0-alpha.1`
steht der Leser unter MIT, 0.0.x stand unter GPL-2.0-only und verträgt sich
nicht mit der Apache-Lizenz von Cesium. Nicht auf 0.0.x zurückgehen, auch wenn
npm die als `latest` führt.

- **AROME-Gebiet:** Westeuropa mit Alpen. Nach Osten reichen die Daten bei 48° N
  nur bis 14,2° O (45° N: 13,6°, 52° N: 15,3°), der Rest des Gitters ist leer.
  Dort endet die Trajektorie mit „Rand des Modellgebiets erreicht“.
- **Säule:** AROME 10, 20, 50, 100, 150, 200 m, dann 1000/950/925/900 und alle
  50 hPa, stündlich; ECMWF 10 m, 100 m, dann 1000/925/850/700/600/500/400/300/250/200 hPa
  in 3-Stunden-Schritten; GFS 10 m (aus dem 0,117°-Datensatz `ncep_gfs013`),
  80 m, 100 m, dann alle 25 hPa, stündlich (ab 120 h 3-stündlich, interpoliert).
  Flächen unter dem Modellgelände werden verworfen.
- **Genauigkeit:** Zwischen den Flächen fehlt Struktur, vor allem beim ECMWF in
  der Grenzschicht (Low-Level-Jet). Für ICON deshalb weiter die Modelllevel.
- **Umfang:** alle Methoden (AROME ohne „Modell-w (3D)“, der Datensatz hat kein w),
  Live-Modus, Trajektorienverlauf, 3D und Exporte.
  Gerechnet wird immer im Browser. Es gibt keine Einzelläufe, kein GRAMET und
  keinen Wettercode (WW), bei AROME und ECMWF auch keine Bewölkung. w wird nur bei
  „Modell-w (3D)“ oder mit Zusatzparametern geladen.
- **Dauer:** Der Bucket liegt in den USA. Drei Höhen über 12 h brauchten im Test
  7 s (ECMWF), 18 s (GFS) und 7–16 s (AROME, je nach Wind); Wiederholungen kommen aus dem Zwischenspeicher.
- **Ablage:** ECMWF und GFS werden aus den Zeitreihen-Dateien gelesen
  (`data/…/chunk_N.om`, viele Termine je Gitterpunkt). Für das feine
  AROME-Gitter bräuchte das bei starkem Wind Tausende Anfragen, deshalb kommt es
  aus `data_spatial/<Datensatz>/<Lauf>/<Termin>.om` (ein Termin, alle Größen;
  `spatial` in `src/config.js`), je Termin aus dem jüngsten Lauf, der ihn
  enthält. Open-Meteo hebt diese Dateien rund 8 Tage auf (Stand 2026-12-23),
  das reicht für den Rückblick von 7 Tagen.
- **Technik:** `meteokit/s3source` (gemeinsam mit dronecast, angemeldet in `src/s3source.js`; Dateizugriff, Verteilung auf mehrere
  Hostnamen wegen des Verbindungslimits im Browser, ETag-Prüfung bei
  Lauf-Updates), `src/s3field.js` (`S3WindField`, erbt Interpolation und
  Zielflächen von `WindField`), Modelle mit `source: "s3"` in `src/config.js`.
  Weitere Modelle auf regulärem Gitter mit u/v-Dateien (z. B. ARPEGE)
  wären dort einzutragen; UKMO liefert Richtung/Betrag statt u/v, RRFS und
  HARMONIE Europa liegen zusätzlich auf projizierten Gittern.

**Zeitband:** Startzeit, Dauer und Richtung in einem Element. Das blaue Quadrat
unter der Achse ist der Start, der orange Punkt darüber das Ende. Liegt das
Ende links vom Start, wird rückwärts gerechnet. „−/+“ bzw. das Mausrad zoomen
die Achse, Doppelklick zeigt alles, „Jetzt“ setzt die aktuelle Uhrzeit (UTC).
Nach vorn reicht die Achse bis zum Modellhorizont, nach hinten so weit wie
unter „Einstellungen → Rückblick“ gewählt (1–7 Tage, Default 1).

**Modellläufe vergleichen** (Expertenmodus, Aufklapper unter der Modellwahl): Ohne Auswahl
rechnet die App mit den jüngsten Daten des Servers (Läufe aneinandergesetzt).
Hier lassen sich stattdessen einzelne Läufe wählen. Ein Lauf: alle Starthöhen
nur mit diesem Lauf. Mehrere Läufe (höchstens 8): Vergleich an der aktiven
Höhe, die Farbe kodiert den Lauf; mehrere Methoden zugleich lehnt die App ab.
Läufe, die die Startzeit nicht abdecken, sind ausgegraut. Gerechnet wird dann
immer im Browser, weil die Trajektorien-API keine Einzelläufe kennt. Das GRAMET
zeigt weiter das Wetter aus den jüngsten Daten (steht im Untertitel), der
Trajektorienverlauf die Werte des gewählten Laufs. GeoJSON-Property: `model_run`.
Technik (`src/modelruns.js`): `run=` zusammen mit `forecast_hours`
(start/end_date sind dabei nicht erlaubt). Eine Laufliste bietet der Server
nicht, sie wird je Termin mit einer kleinen Anfrage sondiert – die
400-Antworten in der Browser-Konsole gehören dazu. Läufe liegen seit
2026-12-18 ca. 18 UTC vor; wie lange sie aufgehoben werden, ist noch offen.

**Starthöhen** am senkrechten Höhenbalken: Klick auf eine freie Stelle fügt eine
Höhe hinzu, Ziehen verschiebt, „ד entfernt, Zahlenfeld bzw. ↑/↓ geben genau
ein. Höchstens 8 Höhen, die Skala ist unten gespreizt, das Maximum (3–10 km,
Default 6 km) steht unter „Einstellungen → Lineal-Maximum“. Jede Höhe behält
ihre Farbe, solange sie am Balken ist, auch beim Verschieben: Die Farbe gehört
der Trajektorie, nicht der Position. Der Balken ist damit die Legende für
Karte, Ergebnisliste, Zusatzansichten und Exporte. Die hervorgehobene **aktive
Höhe** ist die, die Trajektorienverlauf, GRAMET und Live-Modus zeigen.

**Starthöhen-Referenz:** „über Grund (AGL)“ rechnet geländefolgend auf
konstanter Höhe über Grund, „über NN (AMSL)“ auf konstanter absoluter Höhe.
Eine Zeile unter dem Balken rechnet die aktive Höhe am Startort in den jeweils
anderen Bezug um. Der **Markenabstand** (10 min – 6 h) steuert die Zeitmarken,
deren Tooltip bzw. Popup Zeit, Höhe und Wind zeigt.

**Ergebnisliste:** eine Zeile je Trajektorie mit Endzeit oder Abbruchgrund,
das Auge blendet einzelne Linien aus.

**„Trajektorienverlauf (aktive Höhe)“** (`src/altitudeprofile.js`) zeigt Werte
entlang **einer** Trajektorie in gestapelten Diagrammen: Höhe über NN und über
Grund mit Geländeprofil, T/Td, Wind mit Fiedern, Bewölkung und Wetter, auf
Wunsch Δp und w. Die x-Achse ist zwischen Zeit und Distanz umschaltbar, der
Cursor ist mit der Karte gekoppelt. Angedockt wie das GRAMET (s. u.). Diese
Ansicht ersetzt den früheren Knopf „Querschnitt anzeigen“ (Small Multiples
aller Läufe).

„3D-Ansicht" öffnet die zuletzt berechneten Trajektorien als Höhenlinien über
echtem Gelände (CesiumJS, per Vite gebündelt; 3D-Modul lazy). Jede
Trajektorie bekommt eine halbtransparente Wand zum Boden, die Zeitmarken sind
anklickbare Punkte mit denselben Details wie in 2D. Der Überhöhungs-Schieber
(×1–×20) skaliert Gelände und Trajektorien gemeinsam — ohne Überhöhung wirken
Trajektorien über hunderte Kilometer optisch flach. Gelände wählbar:
**Re:Earth** (frei, ohne Token, Standard; Mapterhorn-DEM als quantized-mesh),
**Cesium World Terrain** (braucht einen kostenlosen Ion-Token, Eingabefeld
erscheint bei Auswahl) oder **flach**; bei Dienstausfall fällt die Ansicht
automatisch auf flach zurück. Die Kartengrundlage ist wählbar (Esri-Satellit
hybrid als Standard; auch OSM).
Kamera-Knöpfe am rechten Rand (Zoom, Kippen, Drehen, ⌂ = zentrieren) machen
die Ansicht ohne Maus bedienbar; sie kreisen um den Geländepunkt in der
Bildmitte. Mit Maus/Trackpad: Ziehen = verschieben, Strg+Ziehen =
kippen/drehen, Scrollen = Zoom. Da die
Trajektorien Höhen über NN führen, Cesium aber über dem WGS84-Ellipsoid
rechnet, wird der Versatz am Startpunkt kalibriert (Cesium-Geländehöhe minus
Modellorographie) und im Kopf der Ansicht angezeigt. Eine offene 3D-Ansicht
läuft bei Neuberechnung und im Live-Modus mit.

„GRAMET" öffnet den Wetterquerschnitt entlang **einer** Trajektorie — der
aktiven Höhe, also derselben Auswahl, die auch der Live-Scrub bewegt. Anders
als der Trajektorienverlauf (Werte genau auf Trajektorienhöhe) zeigt er das
Wetter in der ganzen Säule *entlang des Flugpfades*: Wolken, Niederschlag,
Vereisung/Turbulenz,
Isothermen/Isotachen über der Modell-Orographie und dem echten Gelände, dazu
die Bodenzeilen (Wind, Böen, Sicht, ww, T/Td, Luftdruck). Die x-Achse zählt
verstrichene Flugzeit oder — Umschalter „Zeit | Strecke" im Kopf, wird
gemerkt — die zurückgelegte Strecke entlang der Trajektorie (dann stehen die
Uhrzeiten unter der Achse ungleichmäßig, wo der Wind schneller oder langsamer
trägt). Jede Spalte wird an *ihrem* Ort zu *ihrer* Zeit aus dem
Modell gezogen; die Trajektorie selbst liegt als Linie in ihrer korrekten
Höhe (m NN) darin. Bei Rückwärtsläufen steht links die Herkunft und rechts
die gewählte Startzeit (der Kopf nennt beide Zeitpunkte). Verlässt der Pfad
das Modellgebiet oder reicht er über das Ende des Vorhersagezeitraums hinaus,
endet der Querschnitt dort mit sichtbarem Grund.

Die Höhenachse hat zwei Bereiche. „Gesamthöhe" reicht bis knapp über die
Tropopause (höchster Tropopausenpunkt + 2,5 km, damit überschießende
Cb-Gipfel noch ganz sichtbar sind) — nicht bis zum Modelldeckel bei ~20 km,
darüber ist ohnehin nichts mehr zu sehen. „Um die Trajektorie" zoomt auf das
Band zwischen tiefstem Geländepunkt und der höchsten Trajektorienhöhe. Anders
als in droneforecast gibt es hier **keine eingestellte Flughöhe**: die Höhe
ist das Ergebnis der Trajektorienrechnung, kommt also vom Höhenbalken
(AGL oder AMSL je nach Höhenreferenz) und wird als absolute Höhe (m NN)
geplottet — deshalb auch keine Max-Flughöhen-Deckellinie.
Ein geöffnetes GRAMET folgt einem Wechsel der aktiven Höhe; bereits geholte
Gitter bleiben zwischengespeichert, ein Hin-und-Her kostet also keine neuen
Abrufe. Die Darstellung kommt als Web Component aus der Komponentenbibliothek
[meteokit](../meteokit) (s. [Start](#start)).

Das GRAMET ist **angedockt** voreingestellt: es schlägt unten an, die Karte
bleibt darüber sichtbar und bedienbar. Die Höhe lässt sich am Griff der
Leiste ziehen (wird gemerkt), „⤢" schaltet auf die bildschirmfüllende
Ansicht und zurück. Der Chart wird dabei nicht gestaucht — reicht die
Dockhöhe nicht, behält die Wetterfläche ihre Höhe und der Panel-Inhalt
scrollt vertikal; die Zeitangabe bleibt trotzdem sichtbar, weil sie am
Cursor mitreist (s. u.).

Angedockt zeigen **Karte und GRAMET dieselbe Stelle**: der Zeiger über der
Trajektorie setzt eine Linie im Querschnitt (samt Punkt auf der
Profilkurve), der Zeiger im Querschnitt setzt eine Marke auf der Karte.
Verbindendes Element ist die Position *entlang des Weges* — der Cursor ist
also eindimensional, die Höhe dazu ist immer die der Trajektorie, nie die des
Mauszeigers. Liegt der Punkt weit außerhalb des sichtbaren Ausschnitts,
scrollt der Querschnitt waagerecht nach. An echten Selbstkreuzungen bleibt
die Richtung Karte → Querschnitt mehrdeutig (das im Bild nächstliegende
Wegstück gewinnt); die Gegenrichtung ist immer eindeutig.

Die Synchronisierung setzt einen **Mauszeiger** voraus und ist damit heute
eine Desktop-Funktion: auf schmalen Geräten bleibt das GRAMET
bildschirmfüllend (für Karte und Querschnitt nebeneinander ist kein Platz),
und ohne Hover gibt es nichts zu synchronisieren. Eine Touch-Bedienung —
etwa Tippen im Querschnitt, das die Karte darunter mitführt — ist bewusst
offen gelassen.

**Nur ein Overlay zugleich:** Trajektorienverlauf, 3D-Ansicht und GRAMET
belegen dieselbe Fläche über der Karte, das Öffnen des einen schließt deshalb
die anderen (wie die Vorhersageprodukte in droneforecast).

**Im cockpit** öffnen GRAMET, Trajektorienverlauf und 3D-Ansicht statt im Panel
je ein eigenes Fenster (Knöpfe mit „⧉“), alle dürfen zugleich offen sein. Das
Fenster ist `fenster.html?view=gramet|altprofile|view3d`; gerechnet wird weiter nur im Panel,
das Läufe, aktive Höhe, „veraltet“ und Cursor über den Kanal
`wetterheidi-trajectories` schickt (`src/cockpitWindows.js` ↔ `src/fenster.js`).
Höhe wechseln und „einschalten und neu berechnen“ gehen auch vom Fenster aus.
Das trajectories-Panel muss dafür offen sein; nach einem Neuladen ist neu zu
rechnen. Die Hülle schaltet das mit `?windows=1` ein (ab 900 × 500 px), sonst
bleibt alles wie oben. Cesium lädt nur das 3D-Fenster; dessen Kamera bleibt
stehen, solange der Startort gleich bleibt.

Alle Ergebnisanzeigen — Karte, Ergebnisliste, Trajektorienverlauf, 3D-Ansicht
und GRAMET — zeigen immer den **zuletzt gerechneten** Lauf; eine
Parameteränderung allein rechnet nicht neu. Damit das nicht unbemerkt bleibt,
wird der Zustand sichtbar gemacht, sobald sich etwas Pfadbestimmendes ändert
(Startpunkt, Modell, Startzeit, Dauer, Richtung, Höhenreferenz, Methoden,
Starthöhen, Markenabstand, Zusatzparameter, API-Schalter): der Berechnen-Knopf
wird zur Handlungsaufforderung („Trajektorien neu berechnen"), offene Overlays
bekommen ein Hinweisband, über der Ergebnisliste stehen Ort und Startzeit des
gezeigten Laufs, und der Download heißt „Vorigen Lauf herunterladen“. Bewusst wird nichts geschlossen — das nähme den
Kontext, ohne zu erklären, und die übrigen Anzeigen wären genauso alt. Ein
reiner Wechsel der aktiven Höhe zählt nicht dazu: diese Trajektorie ist ja
mitgerechnet. Im Live-Modus entfällt der Hinweis, weil dort ohnehin sofort neu
gerechnet wird. Scheitert eine Berechnung oder wird sie abgebrochen, bleibt der
vorige Lauf auf dieselbe Weise stehen.

Berechnen geht erst, wenn die Angaben zum Modelllauf geladen sind. Scheitert
dieser Abruf, wiederholt ihn die App von selbst (nach 10 s, dann in wachsenden
Abständen bis 60 s, sofort bei neuem Startpunkt oder wenn das Netz zurück ist).

**Expertenmodus** („Experte“ im Kopf) blendet die
[Modellläufe](#bedienung), das Zahlenfeld für die Dauer und
die **Methoden-Häkchen** ein (konstante Höhe, isobar, isentrop, Modell-w
sobald verfügbar). Mehrere Höhen × eine Methode oder eine Höhe × mehrere
Methoden — beides zugleich lehnt die App mit Hinweis ab (unlesbar). Bei
mehreren Methoden kodiert die Farbe die Methode (plus Strichlierung als
Zweitkodierung), alle Methoden teilen sich ein Windfeld, und im
Trajektorienverlauf ist die Methode im Kopf wählbar.

Der **Live-Modus** rechnet die aktive Höhe bei jeder Bewegung am Höhenbalken
neu (entprellt, ~200 ms); die übrigen Höhen bleiben als gepinnte Vergleiche
stehen. Das Windfeld samt Punkt-Cache bleibt dabei erhalten, solange Modell,
Vertikaloption, Startzeit, Dauer und Richtung gleich bleiben — nach der ersten
Bewegung kommt praktisch alles aus dem Cache und der Balken reagiert flüssig.
Offene Zusatzansichten laufen mit.

**Einstellungen** (unten im Panel):

- *API abrufen* (Default an): Rechnung auf dem Trajektorien-Server
  (`trajectory.wetterheidi.de`, Fallback `trajectory.mah.priv.at`). Aus:
  Rechnung im Browser direkt gegen die Modelllevel-API.
- *Zusatzparameter*: T, Td, RH, Bedeckungsgrad und WW an den Zeitmarken
  (Popup und Export). Td wird aus spezifischer Feuchte und Druck über die
  Magnus-Formel (über Wasser) berechnet — bewusst nicht die dew_point-Variable
  der API (Eis-Sättigung). Opt-in, weil die Abrufe damit etwa doppelt so groß
  werden.
  Das WW-Symbol (Trajektorienverlauf) und das Kürzel im Popup zeigen auch
  Schneeregen, den der ICON-Wettercode nicht kennt: abgeleitet aus Code, T und
  RH in 2 m unter der Marke (`meteokit/precipphase`, Koistinen & Saltikoff
  1998). Weicht es vom Code ab, nennt das Popup auch den („-RASN (Modell:
  -RA)“). Schneeschauer bleiben beim Code. Der Export behält den Code und enthält die 2-m-Werte
  (`temperature_2m_c`, `relative_humidity_2m_pct`).
  Liefert der Trajektorien-Server Bewölkung und WW nicht (lokaler
  OM-Datensatz ohne `cloud_cover`/`weather_code`), holt die App beide samt
  T und RH in 2 m an den Zeitmarken nach (`src/metfill.js`, nächster Gitterpunkt). Ebenso die
  Vertikalgeschwindigkeit w, sobald die Modelllevel-API sie anbietet (auch
  ohne Zusatzparameter, wie im Browser-Rechenweg).
- *Lineal-Maximum* und *Rückblick* (s. o.).
- *Höhe* (m/ft — gilt für Anzeige *und* Eingabe) und *Wind* (km/h, m/s, kt);
  intern wird durchgehend SI gerechnet, die Exporte bleiben SI.
- *Eigene GPX-Tracks*: fremde Tracks oder Routen zum Vergleich auf die Karte
  legen. Für eine echte Verifikation gegen den Modellwind gibt es die
  [Hindcast-Seite](#hindcast--modellverifikation-diagnose).

**Karte:** OSM oder Esri-Satellit (hybrid), Lufträume (openflightmaps) und
Lufträume weltweit (openAIP), Zeichen-/Messwerkzeuge (Leaflet-Geoman: Marker,
Linien mit Peilung/Distanz, Kreise mit Radius). Unten links stehen Koordinaten
und Geländehöhe unter dem Mauszeiger. Alle Einstellungen werden im Browser
gespeichert.

**Konsolen-Monitor:** `?debug=1` an die URL (oder `localStorage.trajDebug =
"1"`) protokolliert jeden Interpolationsaufruf in der Browser-Konsole: Zeit,
Position, Zielfläche, Ergebnis-Wind sowie je Gitterpunkt Bilinear-Gewicht,
verwendetes ICON-Level-Bracket, Höhen, Interpolationsgewicht und (falls
geladen) p, T und w.

**Herunterladen** exportiert den zuletzt berechneten Lauf als **GeoJSON**
(FeatureCollection: je Höhe eine LineString mit Höhe als dritter Koordinate,
Zeitstempeln je Stützpunkt und allen Berechnungs-Metadaten in den properties,
dazu die Zeitmarken als Points mit Wind), **GPX** oder **KML**.

**In 3DWx abfahren** (`src/open3dwx.js`) öffnet https://3dwx.wetterheidi.de und
fährt die Bahnen dort aus dem Ballonkorb oder von außen ab, beginnend mit der aktiven
Höhe. Alle gezeigten Bahnen gehen mit, sind dort als Linien in ihrer Farbe zu
sehen und stehen zur Auswahl.

- **Zugriff:** 3DWx braucht das eigene Pförtner-Häkchen **3dwx**; weder
  „trajectories“ noch „cockpit“ genügt. Der Klick prüft das vorher (das Favicon
  von 3DWx liegt hinter dem Pförtner). Ohne Zugriff bleibt man hier und bekommt
  einen Hinweis. Nur ein erlaubter Klick zählt dort als Besuch. Ist die Sitzung
  abgelaufen, fragt 3DWx nach der Anmeldung und fährt danach weiter.
- **Übergabe:** direkt von Fenster zu Fenster (`postMessage`), nichts läuft über
  Server oder Adresszeile. Dieses Fenster muss dafür offen bleiben, bis 3DWx
  geladen ist.
- **Nur auf** `*.wetterheidi.de` (auch im cockpit) und lokal sichtbar, nicht auf
  vps.mah.priv.at. Lokal testen: 3DWx mit `npx vite --port 5199` starten, hier
  `VITE_3DWX_URL=http://localhost:5199 npm run dev`.

## Hindcast / Modellverifikation (`/diagnose/`)

Eigene Seite mit gleichem Grundaufbau, aber Petrol statt Blau als
Erkennungsfarbe. Die beiden Seiten verlinken gegenseitig: „Hindcast“ im Kopf der
Vorhersage, „→ Vorhersage“ im Kopf des Hindcasts.

- **Eingabe:** GPX-Track mit Zeit und Höhe je Punkt, per Dateiwahl oder Drag &
  Drop. Der Track bleibt im Browser, an den Server gehen nur Gitterpunkte.
  Dateien nur mit Wegpunkten (`wpt`) oder einer Route (`rtept`) werden mit
  dem Hinweis abgewiesen, das Tracklog der Fahrt zu exportieren. Beginn und Ende werden auf Start und Landung vorbelegt (Höhe 8 m über dem
  Anfangswert bzw. Stillstand am Ende) und sind änderbar.
- **Modelle:** D2, EU und Global, einzeln oder zum Vergleich. Wie weit das
  Archiv zurückreicht, fragt die Seite beim Laden **live beim Server** ab
  (unterstes Modelllevel mit `past_days=92`, erste Stunde mit Wert). Modelle,
  deren Archiv oder Gebiet die Fahrt nicht abdeckt, sind mit Grund ausgegraut.
- **Einzelne Modellläufe (optional):** Aufklapper mit den Läufen je Modell, die
  vor Fahrtbeginn gestartet sind, die ganze Fahrt abdecken und noch auf dem
  Server liegen, mit Vorlaufzeit. Jeder Lauf wird eine eigene Spur
  (durchgezogen, Farbton des Modells, dunkel = neuer Lauf) und eine Spalte in
  der Tabelle. Ab zwei Läufen eines Modells erscheint das Diagramm „Ablage über
  der Vorlaufzeit“ (Ende und Mittel, abgebrochene Spuren fehlen). Ab fünf
  Spuren entfallen die Windpfeile der Läufe. Export-Schlüssel z. B.
  `icon_d2_lauf_20261219T06Z`, der GeoJSON-Re-Import erkennt sie.
- **Rechnung:** derselbe Rechenkern wie die Vorhersage (`WindField`, native
  Gitterpunkte, bilinear/vertikal linear/zeitlich linear). Die Zielhöhe ist die
  GPS-Höhe über NN (bei Druckhöhe: die Druckfläche, s. u.) zu jedem Zeitpunkt (`computeAlongProfile` in
  `src/integrator.js`): Schritt von Trackpunkt zu Trackpunkt, Lücken auf 30 s
  unterteilt, Petterssen bis 0,1 m konvergiert. Liegt die GPS-Höhe unter dem
  Modellgelände, wird das unterste Modelllevel genommen (Anteil steht im
  Ergebnis), statt abzubrechen.
- **Höhe ist Druckhöhe (QNE):** ADS-B-/Transponder-Tracks (z. B.
  `balloon-history`) enthalten keine Höhe über NN, sondern die Druckhöhe der
  Standardatmosphäre (1013,25 hPa) in 25-ft-Stufen. Die Seite erkennt das an
  den Höhensprüngen (`looksLikePressureAltitude` in `src/diagnose/track.js`,
  ≥ 90 % der Sprünge Vielfache von 7,62 m) und setzt das Häkchen „Höhe ist
  Druckhöhe“ selbst; es lässt sich von Hand umstellen. Dann ist das Ziel je
  Punkt die Druckfläche p = ISA(Druckhöhe): bei den Modellleveln `WindField`
  mit `{type: "pressure"}` (Modelldruck der Level, ln p), beim
  Druckflächen-Vergleich `PressureField.windAt(…, pHpa)` (ln p zwischen
  Bodendruck und Druckflächen). Liegt die Fläche im Gelände, gilt wie sonst
  das unterste Level bzw. der 10-m-Wind. Anzeige und Export behalten die
  Druckhöhe („… Druckhöhe“ statt „… NN“, GeoJSON
  `altitude_reference: "pressure_altitude"`, GPX/KML-Name „(Höhen =
  Druckhöhe)“, CSV-Spalte `gps_druckhoehe_m`). Hintergrund: Bei Hochdruck
  liegt die echte Höhe leicht 100–200 m darüber; bei einer ADS-B-Alpenfahrt
  am 2026-12-15 (QNH ~1029 hPa, ~1 m/s Scherung je 100 m) sank die
  Endablage damit von 30/40/55 km auf 14/10/24 km (D2/EU/Global).
- **Vergleich auf Druckflächen (optional):** Häkchen „10 m + Druckflächen“ und
  Modellwahl (ICON-D2/EU/Global, ECMWF IFS 0,25°, GFS, UKMO, AROME France,
  HARMONIE-AROME, RRFS CONUS und RRFS North America – RRFS erst ab ca.
  2026-10 im Archiv). Daten von Open-Meteo, jüngste Läufe aneinandergesetzt:
  **ECMWF, GFS und AROME France aus dem S3-Bucket** (`src/diagnose/s3columns.js`,
  ohne Aufruflimit, Archiv ab Anfang 2024), die übrigen von der öffentlichen
  **Historical-Forecast-API** (mindestens bis 2026-06 zurück). Rechnung in
  `src/diagnose/pressurefield.js`, für beide Quellen gleich: 10-m-Wind auf Geländehöhe + 10 m, darüber
  die Druckflächen 1000–200 hPa auf ihrer geopotenziellen Höhe, linear in der
  Höhe; Flächen mit p ≥ Bodendruck (von der API unter Gelände extrapoliert)
  werden verworfen. Horizontal bilinear auf einem Gitter in Modellauflösung
  (jeweils nächste Modellzelle), zeitlich linear zwischen den Terminen (ECMWF aus
  S3 3-stündlich; die API interpoliert selbst auf Stunden). Die S3-Säule bildet
  nach, was die API ableitet: Geländehöhe aus dem Copernicus-DEM, Bodendruck aus
  dem Druck auf NN. Vergleich beider Wege am 2026-12-23 an 2-h-Fahrten aus 2024
  und 2026: Wind zu gleichen Terminen höchstens 0,2 m/s verschieden; Endpunkte bei GFS und
  AROME 10–60 m, bei ECMWF wegen der Zeitinterpolation 0,3–0,9 km auseinander. „GFS“ ist aus S3
  das reine GFS; die API mischt in Nordamerika HRRR dazu. Erst wird der Korridor entlang
  des GPS-Tracks geladen, dann nur fehlende Ecken nach. Die Spur erscheint
  grün gepunktet als eigene Spalte (z. B. „EU·p“). Zweck: Gewinn der nativen
  Modelllevel gegenüber Druckflächen (gleiches Modell) bzw. Modellvergleich.
  **Kontingent (nur API-Modelle):** Die freie API zählt je Ort und je angefangene 10 Variablen
  einen Aufruf (600/min, 5000/h, 10 000/Tag, je IP); eine ICON-D2-Fahrt kostet
  einige hundert. Beim Minutenlimit wartet die Seite 60 s und rechnet weiter,
  beim Stunden-/Tageslimit bricht sie mit Hinweis ab.
  Einzelläufe (`single-runs-api`, `run=` + `forecast_hours`) sind in
  `PressureField` schon angebunden (Option `run`), in der Oberfläche für die
  Druckflächen aber noch nicht wählbar (für die Modelllevel schon, s. o.).
- **Ergebnis:** Spuren auf der Karte, Zeitschieber mit Ablage je Modell,
  Kennzahlen (Ablage Ende/max./mittel, Verlagerung, Vektor-Windfehler RMS,
  Geschwindigkeits-Bias, mittlerer Richtungsfehler), Kompassrose am Readout
  (GPS-Kurs + Driftrichtung je Modell zum Zeitpunkt), Diagramme (Abstand,
  Geschwindigkeit, Richtungsabweichung Δ = Modell-Driftrichtung − GPS-Kurs in
  −180…180° mit ±30°-Band, Achse um 0° gespreizt (asinh, `AsinhScale`); GPS-Fahrt 1,5–3 m/s blass, darunter ausgeblendet)
  und Download. **GeoJSON/GPX/KML** (`src/diagnose/export.js`) enthalten
  GPS-Track und Modellspuren mit Höhe (über NN), Zeit und Farbe, um sie später
  ohne neue Rechnung anzuzeigen – z. B. per GPX auf der Vorhersageseite
  („Eigene GPX-Tracks“), in Google Earth (KML) oder geojson.io/uMap/QGIS.
  Die GeoJSON-Spuren tragen zusätzlich Kennzahlen, Status/Abbruchgrund und je
  Punkt Ablage sowie Modellwind am GPS-Ort, der GPS-Track den Höhenbezug
  (`altitude_reference`); **CSV** ist die Punkttabelle.
- **Ergebnis wieder laden:** Das Ladefeld nimmt neben GPX auch einen
  Hindcast-GeoJSON-Export (erkannt an `kind: "gps_track"`, neuere Dateien mit
  `format: "hindcast-v1"` und `computed_at`). Die Seite zeigt ihn ohne
  Rechnung genauso an wie ein frisch gerechnetes Ergebnis; Kennzahlen,
  Diagramme, Kompassrose und Windpfeile entstehen wie sonst aus den Punkten
  (`parseHindcastGeoJSON` → `drawResults`). Der Track ist dann nur der
  ausgewertete Abschnitt; „Diagnose berechnen“ rechnet darauf neu, solange
  das Serverarchiv reicht. Rundung im Export: Lage ~1 m, Höhe 1 m, Wind
  0,1 m/s / 1°.
  Die zuletzt gewählte Formatwahl liegt in `localStorage`.
- **GRAMET entlang der Fahrt:** Wetterquerschnitt zu Ort und Zeit des
  GPS-Tracks (nicht der Modellspur), dasselbe Modul wie auf der
  Vorhersageseite (`src/gramet.js`, angedockt oder Vollansicht). Wählbar ist
  jedes ICON-Modell, dessen Archiv und Gebiet die Fahrt abdecken, auch ohne
  dass es gerechnet wurde. Immer aus den jüngsten Läufen aneinandergesetzt,
  nicht aus gewählten Einzelläufen. Bei Druckhöhe (QNE) wird die Fahrtlinie mit
  dem Modelldruck des Gitters in m NN umgerechnet
  (`heightsFromPressureAltitude` in `src/diagnose/track.js`). Geht auch mit
  einer wieder geladenen Ergebnisdatei, solange das Serverarchiv reicht. Es
  gehört zum angezeigten Ergebnis: nach geänderten Eingaben erscheint der
  Hinweis „zeigt den vorigen Lauf“.
- **Maussync:** Gemeinsame Größe ist der Index in den GPS-Track (Modellspur-
  Punkt i = GPS-Punkt i). Maus über GPS-Track oder Modellspur (Trefferradius
  20 px, Antippen am Handy) bzw. über einem Diagramm setzt den Zeitschieber;
  Karte, Readout und die übrigen Diagramme (senkrechte Linie + Tooltip) ziehen
  mit, ebenso ein offenes GRAMET in beide Richtungen (`src/cursorsync.js`).
  Die Position bleibt stehen, wenn die Maus die Spur verlässt.
- **Ansicht:** Bedienfeld am Desktop per Ziehgriff am linken Rand oder
  ⇔-Knopf verbreiterbar (340 px bis 1100 px). Die Diagramme wachsen mit
  (`aspect-ratio`, gedeckelt auf 38 vh). Einheiten für Höhe (m/ft),
  Geschwindigkeit (km/h, m/s, kt) und Strecke (km, NM, mi) über `src/units.js`.
  Ohne eigene Wahl werden die Einheiten der Vorhersageseite übernommen. Die
  Exporte bleiben in SI. Breite und Einheiten liegen in `localStorage`.

## Meteorologik

- **Integration:** Petterssen-Schema (iterativ-implizit, wie HYSPLIT) mit
  adaptivem Zeitschritt (Verschiebung ≤ 0,75 Gitterweiten, 60–900 s).
  Rückwärtstrajektorien sind derselbe Algorithmus mit negativem Zeitschritt.
- **Interpolation:** horizontal bilinear zwischen den vier umgebenden
  Gitterpunkten, vertikal linear in der Höhe zwischen den nativen ICON-Leveln,
  zeitlich linear zwischen den Stundenterminen. Immer komponentenweise (u, v) —
  nie über Betrag/Richtung.
- **Vertikalbewegung** (wie HYSPLIT wählbar, per Methoden-Häkchen):
  - *konstante Höhe* — „AGL" geländefolgend über Grund, „AMSL" absolut über NN
  - *isobar* — am Startpunkt wird der Druck p₀ in der Starthöhe diagnostiziert,
    die Trajektorie folgt dann der p₀-Fläche (Druck-Interpolation in ln p)
  - *isentrop* — analog mit der potentiellen Temperatur θ₀ = T·(1000/p)^0.2854;
    der erste θ-Durchgang von unten wird verwendet (θ kann in labilen
    Schichten nicht-monoton sein)
  - *Modell-Vertikalbewegung (3D)* — Höhe wird mit dem Modell-w
    Petterssen-gemittelt mitintegriert; die Option schaltet sich automatisch
    frei, sobald der Server die Vertikalgeschwindigkeit anbietet (Erkennung
    beim App-Start, Einheiten aus der API-Antwort)
  Schneidet die Zielfläche das Gelände oder verlässt sie den Datenbereich,
  stoppt die Trajektorie mit sichtbarem Grund. Bei absoluten Zielhöhen
  (konstant AMSL, 3D) zählt dafür die bilinear interpolierte Modellorographie
  am Ort, nicht jede einzelne Gittersäule; ausgegeben wird dann exakt die
  Zielhöhe.
- **Geometrie:** Kugelgeometrie mit cos(Breite)-Korrektur der Längenverlagerung.
- **Grenzen:** Am Rand des Modellgebiets, am Ende des Datenzeitraums oder bei
  Datenlücken stoppt die Trajektorie mit sichtbarem Grund statt zu extrapolieren.

## Lizenzhinweise

`lizenzen.html` (verlinkt unten im Panel beider Seiten) nennt die mitgelieferten
Bibliotheken samt Lizenztexten. `scripts/licenses.mjs` erzeugt sie bei jedem
Build aus `package-lock.json` und `node_modules`. Von Hand zu pflegen ist dort
nur die Liste der direkt von unpkg geladenen Bibliotheken (`CDN`).

## Struktur

| Datei | Zweck |
|---|---|
| `src/integrator.js` | Petterssen-Integrator (Vorhersage + `computeAlongProfile` für den Hindcast), reine Mathematik, ohne I/O |
| `src/windfield.js` | Datenzugriff: Levelfenster, Punkt-Cache, 4-D-Interpolation |
| `src/config.js` | Server (Hosts aus `meteokit/config`), Modellgitter/BBoxen, feste Höhen-Farbzuordnung |
| `src/app.js` | Leaflet-UI (Vorhersage) |
| `src/timeline.js` | Zeitband (Start, Dauer, Richtung) |
| `src/altitudeprofile.js` | Trajektorienverlauf der aktiven Höhe (lazy; nutzt `crosssection.js` und `pathgeo.js`) |
| `src/geocode.js`, `src/coords.js` | Ortssuche (Photon) und Koordinateneingabe (Dezimal/MGRS) |
| `src/geoman.js` | Zeichen-/Messwerkzeuge auf der Karte |
| `src/units.js` | Anzeige-Einheiten (m/ft, km/h/m/s/kt) |
| `src/geoexport.js` | Gemeinsame Export-Helfer (GPX-Kopf/-Farben, KML-Farben/-Koordinaten, XML-Escaping, Download) für Vorhersage und Hindcast |
| `diagnose/index.html`, `src/diagnose/` | Hindcast-Seite: `app.js` (UI), `track.js` (GPX, Start/Landung, Kennzahlen; ohne DOM), `archive.js` (Archivtiefe live), `pressurefield.js` (Vergleichswind auf Druckflächen, öffentliche Open-Meteo-API), `export.js` (GeoJSON/GPX/KML + Re-Import, ohne DOM) |
| `css/diagnose.css` | Hindcast-Unterschiede zu `css/style.css` (Petrol, Tabelle, Legende) |
| `src/view3d.js` | 3D-Ansicht (CesiumJS lazy; Re:Earth / Ion / flat; Esri / OSM) |
| `src/gramet.js` | GRAMET-Querschnitt entlang der aktiven Trajektorie bzw. der gefahrenen Strecke im Hindcast (lazy, Web Component aus `meteokit/gramet`), Dock-Anordnung |
| `src/cockpitMap.js` | cockpit-Panel ohne Karte (`?nomap=1`): veröffentlicht Läufe, GPX-Tracks und Cursor an die cockpit-Karte (`meteokit/layers`) |
| `src/cockpitWindows.js` | Panelseite der cockpit-Fenster (`?windows=1`): Läufe, Auswahl und Cursor an `fenster.html` |
| `fenster.html`, `src/fenster.js` | GRAMET, Trajektorienverlauf bzw. 3D-Ansicht als eigenes cockpit-Fenster, ohne Rechnung; Cesium nur für 3D |
| `src/cursorsync.js` | Gemeinsame Positionsanzeige Karte ↔ GRAMET / Trajektorienverlauf (hält die eine Wegpunktliste, die alle benutzen) |
| `test/` | Offline-Tests (Kreisschluss, Umkehrbarkeit, Bodenprüfung, Hindcast, Modellläufe, Bodenwetter/Schneeregen) + Live-Smoke-Test |

`meteokit/*` wird importiert von `config.js`, `windfield.js`, `app.js`,
`metfill.js`, `gramet.js`, `altitudeprofile.js` und `diagnose/` (Hosts,
Host-Fallback, GRAMET, Schneeregen, Lufträume).

Levelzählung der API: N=1 oberstes Level, N=65 (D2), N=74 (EU) bzw. N=120 (Global) unterstes
(~10 m AGL). Windvariablen kommen in km/h und werden intern in m/s geführt.
