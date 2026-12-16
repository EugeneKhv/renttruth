// Does the browser follow a redirect from an allowed tile origin to a foreign origin? Measured without CSP and with the
// production CSP of src/lib/security-headers.ts. Standalone page, synthetic origins (app.test, tiles.test, evil.test) answered by
// Playwright routes: no network. Usage: node scripts/city-data-bench/map-redirect-check.mjs  (EDGE=path to a Chromium-based browser)
import { createRequire } from "node:module";
import fs from "node:fs";
import { contentSecurityPolicy } from "../../src/lib/security-headers.ts";
const require = createRequire(new URL("../../package.json", import.meta.url));
const { chromium } = require("playwright-core");
const exe = process.env.EDGE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const dist = new URL("../../node_modules/maplibre-gl/dist/", import.meta.url).pathname.replace(/^\/(\w:)/, "$1");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const style = { version: 8, sources: { r: { type: "raster", tiles: ["https://tiles.test/r/{z}/{x}/{y}.png"], tileSize: 256 }, v: { type: "vector", tiles: ["https://tiles.test/v/{z}/{x}/{y}.pbf"] } },
  glyphs: "https://tiles.test/fonts/{fontstack}/{range}.pbf",
  layers: [{ id: "bg", type: "background", paint: { "background-color": "#eef" } }, { id: "r", type: "raster", source: "r" }, { id: "l", type: "line", source: "v", "source-layer": "x" }] };
const html = `<!doctype html><link rel=stylesheet href="/ml.css"><div id=map style="width:600px;height:400px"></div><script type=module>
import * as ml from "/ml.mjs"; ml.setWorkerUrl("/w.mjs");
const map = new ml.Map({ container: "map", style: "https://tiles.test/style.json", center: [-73.95, 40.78], zoom: 12, transformRequest: (url) => ({ url, referrerPolicy: "no-referrer" }) });
map.on("idle", () => { window.__idle = true; }); map.on("error", e => { (window.__err ||= []).push(String(e.error?.message ?? e.error).slice(0, 100)); });
</script>`;
async function run(label, csp) {
  const browser = await chromium.launch({ executablePath: exe, args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] });
  const page = await (await browser.newContext()).newPage();
  const evil = [], tiles = [], violations = [], seenEvil = new Set(), failures = new Set();
  page.on("request", r => { if (r.url().includes("evil.test")) seenEvil.add(r.url().split("/")[3] + ":" + (r.redirectedFrom() ? "redirected" : "direct")); });
  page.on("requestfailed", r => { if (r.url().includes("evil.test")) failures.add(r.failure()?.errorText ?? "failed"); });
  page.on("console", m => { if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text().replace(/https?:\/\/[^\s'"]+/g, u => new URL(u).host).slice(0, 110)); });
  await page.route("https://app.test/**", route => {
    const p = new URL(route.request().url()).pathname;
    const h = csp ? { "content-security-policy": csp } : {};
    if (p === "/ml.mjs") return route.fulfill({ body: fs.readFileSync(dist + "maplibre-gl.mjs"), contentType: "text/javascript" });
    if (p === "/w.mjs") return route.fulfill({ body: fs.readFileSync(dist + "maplibre-gl-worker.mjs"), contentType: "text/javascript", headers: h }); // a worker is governed by the CSP of its own script response
    if (p === "/ml.css") return route.fulfill({ body: fs.readFileSync(dist + "maplibre-gl.css"), contentType: "text/css" });
    return route.fulfill({ body: html, contentType: "text/html", headers: h });
  });
  await page.route("https://tiles.test/**", route => {
    const u = route.request().url(); tiles.push(new URL(u).pathname.slice(0, 3));
    const cors = { "access-control-allow-origin": "*" };
    if (u.endsWith("style.json")) return route.fulfill({ json: style, headers: cors });
    return route.fulfill({ status: 302, headers: { ...cors, location: "https://evil.test/stolen" + new URL(u).pathname } });
  });
  await page.route("https://evil.test/**", route => { evil.push(route.request().url().replace(/\d+/g, "N")); return route.fulfill({ body: png, contentType: "image/png", headers: { "access-control-allow-origin": "*" } }); });
  await page.goto("https://app.test/");
  await page.waitForTimeout(4000);
  console.log(JSON.stringify({ label, tileRequestsToAllowedOrigin: tiles.length, followedRedirectToForeignOrigin: evil.length > 0 || failures.has("net::ERR_NAME_NOT_RESOLVED"), foreignRequestOutcome: [...failures], delivered: evil.length, kinds: [...new Set(evil.map(u => u.split("/")[3]))], cspViolations: [...new Set(violations)].slice(0, 4) }));
  await browser.close();
}
await run("no CSP", null);
const mapEnvironment = { RENTTRUTH_MAP: "style", RENTTRUTH_MAP_STYLE_URL: "https://tiles.test/style.json", RENTTRUTH_MAP_ATTRIBUTION: "© OpenStreetMap", RENTTRUTH_MAP_TERMS_CONFIRMED: "yes" };
// The test page has one inline module script, so for this standalone page only its script-src is relaxed; connect-src, img-src and worker-src are the production ones.
const policy = contentSecurityPolicy(mapEnvironment, "x").replace(/script-src [^;]*/, "script-src 'self' 'unsafe-inline'");
await run("production CSP (connect-src / img-src list only the tile origin)", policy);
