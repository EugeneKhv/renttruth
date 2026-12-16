// Copies the MapLibre worker and the licence notices next to the site's static files (public/maplibre/, not in Git).
// The bundler cannot locate the worker by itself, so the map passes its URL (/maplibre/maplibre-gl-worker.mjs) to the
// library. Runs before `dev` and `build`, so every build produces them. It stops the build if the worker does not belong
// to the installed library version.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const packageFile = require.resolve("maplibre-gl/package.json");
const library = JSON.parse(fs.readFileSync(packageFile, "utf8"));
const dist = path.join(path.dirname(packageFile), "dist");
const worker = fs.readFileSync(path.join(dist, "maplibre-gl-worker.mjs"), "utf8");
const main = fs.readFileSync(path.join(dist, "maplibre-gl.mjs"), "utf8");
// The version is written into the licence banner of the worker and into the library itself.
if (!worker.includes(`/blob/v${library.version}/LICENSE.txt`) || !main.includes(`\`${library.version}\``)) {
  throw new Error(`MapLibre worker does not match maplibre-gl ${library.version}`);
}
const target = path.join(process.cwd(), "public", "maplibre");
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(target, "maplibre-gl-worker.mjs"), worker);

// BSD-3-Clause requires the licence text to travel with the binary form: the library's own and its runtime dependencies'.
const notices = [`maplibre-gl ${library.version} (${library.license})\n\n${fs.readFileSync(path.join(path.dirname(packageFile), "LICENSE.txt"), "utf8")}`];
for (const name of Object.keys(library.dependencies ?? {})) {
  try {
    const file = path.join(path.dirname(packageFile), "..", name, "package.json"); // hoisted next to maplibre-gl
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    const licenceFile = fs.readdirSync(path.dirname(file)).find(item => /^licen[sc]e(\.|$)/i.test(item));
    notices.push(`${info.name} ${info.version} (${typeof info.license === "string" ? info.license : JSON.stringify(info.license)})${licenceFile ? `\n\n${fs.readFileSync(path.join(path.dirname(file), licenceFile), "utf8")}` : ""}`);
  } catch {
    notices.push(`${name} (licence file not found; see its package)`);
  }
}
fs.writeFileSync(path.join(target, "NOTICE.txt"), `${notices.join("\n\n----------------------------------------\n\n")}\n`);
