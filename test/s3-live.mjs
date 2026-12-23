// Live-Test der S3-Modelle (ECMWF, GFS): Trajektorien ab München in allen
// Vertikaloptionen, Dauer und Zahl der Anfragen. Aufruf: npm run test:live:s3
import { S3WindField } from "../src/s3field.js";
import { S3Source } from "../src/s3source.js";
import { computeTrajectory } from "../src/integrator.js";
import { MODELS } from "../src/config.js";

const lat0 = 48.14, lon0 = 11.57;
const t0 = Math.ceil(Date.now() / 3600e3) * 3600e3, hours = 24;
const models = process.argv[2] ? [process.argv[2]] : ["ecmwf_ifs025", "gfs025"];
const only = process.argv[3]; // z. B. "theta"
for (const key of models) {
  for (const [vmotion, heightM, mode] of [["height", 1500, "agl"], ["height", 100, "agl"], ["height", 3000, "amsl"],
    ["pressure", 3000, "amsl"], ["theta", 3000, "amsl"], ["z3d", 3000, "amsl"]]) {
    if (only && vmotion !== only) continue;
    let n = 0, bytes = 0;
    const source = new S3Source({ fetchImpl: async (u, o) => {
      const r = await fetch(u, o);
      n++;
      if (o.method !== "HEAD") bytes += +r.headers.get("content-length");
      return r;
    } });
    const wf = new S3WindField(key, { source });
    const start = Date.now();
    await wf.init(lat0, lon0, heightM, t0, t0 + hours * 3600e3, vmotion, vmotion === "theta");
    let target = { type: "height", mode, value: heightM };
    if (vmotion !== "height") {
      const d = await wf.diagnoseAt(lat0, lon0, heightM, mode, t0);
      if (d.error) throw new Error(d.error);
      target = { type: vmotion, value: { pressure: d.p, theta: d.theta, z3d: d.zAmsl }[vmotion] };
    }
    const r = await computeTrajectory({ windAt: wf.windAt.bind(wf), lat0, lon0, target, t0Ms: t0,
      durationHours: hours, gridMeters: MODELS[key].gridMeters });
    const m = r.markers.at(-1);
    console.log(`${key} ${vmotion} ${heightM} m ${mode} (Ziel ${target.value.toFixed(1)}): ${r.status} ${r.reason ?? ""} ` +
      `${((Date.now() - start) / 1000).toFixed(1)} s, ${n} Anfragen, ${(bytes / 1e6).toFixed(1)} MB → ` +
      `${m.lat.toFixed(2)}/${m.lon.toFixed(2)} z=${m.z.toFixed(0)} ${Math.hypot(m.u, m.v).toFixed(1)} m/s` +
      (m.met ? ` met ${JSON.stringify(m.met)}` : ""));
    if (r.status !== "ok") process.exitCode = 1;
  }
}
