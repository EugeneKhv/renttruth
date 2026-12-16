// Timing of the block "nypd-neighborhood-crime" against the real datasets (no token).
// cold: a new gateway per load, so the dataset coverage is read too (4 requests);
// warm: one gateway, coverage remembered (2 requests); parallel: warm loads, N at a time.
// Usage: [N=30] node bench-crime.mjs
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const { createGateway } = await import(new URL("gateway.ts", root).href);
const { createBlockRegistry } = await import(new URL("registry.ts", root).href);
const wanted = Number(process.env.N ?? 30);

async function soda(params) {
  const url = new URL("https://data.cityofnewyork.us/resource/5uac-w243.json");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return (await fetch(url)).json();
}
const boroughs = ["MANHATTAN", "BRONX", "BROOKLYN", "QUEENS", "STATEN ISLAND"];
const centers = [];
for (let i = 0; i < wanted; i += 1) {
  const [found] = await soda({ $select: "latitude,longitude", $where: `boro_nm='${boroughs[i % 5]}' AND latitude IS NOT NULL AND latitude!='0.0'`, $order: ":id", $limit: "1", $offset: String(Math.floor(Math.random() * 8_000)) });
  centers.push({ latitude: Number(found.latitude), longitude: Number(found.longitude) });
}
const building = coordinates => ({ bin: "1000000", baseBbl: null, mapPlutoBbl: null, coordinates, address: null });
const make = () => createBlockRegistry({ gateway: createGateway({ requestsPerMinute: 100_000 }) }).get("nypd-neighborhood-crime").adapter;
const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))];
const summary = (name, times, failures) => console.log(name.padEnd(22), `n=${times.length + failures}`, `failed=${failures}`,
  `median=${quantile(times, 0.5)} ms`, `p95=${quantile(times, 0.95)} ms`, `max=${Math.max(...times)} ms`);

async function timed(adapter, point) {
  const start = Date.now();
  try {
    await adapter.load(building(point), AbortSignal.timeout(10_000));
    return { ms: Date.now() - start };
  } catch (error) {
    return { ms: Date.now() - start, error: error?.kind ?? String(error) };
  }
}
async function run(name, points, adapterFor, parallel) {
  const times = [], errors = [];
  for (let i = 0; i < points.length; i += parallel) {
    const results = await Promise.all(points.slice(i, i + parallel).map(point => timed(adapterFor(), point)));
    for (const result of results) {
      if (result.error) errors.push(result.error);
      else times.push(result.ms);
    }
  }
  summary(name, times.length ? times : [0], errors.length);
  if (errors.length) console.log("  errors:", errors.join(","));
}
await run("cold (4 requests)", centers.slice(0, 10), make, 1);
const shared = make();
await shared.load(building(centers[0]), AbortSignal.timeout(10_000));
await run("warm (2 requests)", centers, () => shared, 1);
for (const parallel of [4, 8]) await run(`warm, ${parallel} at once`, centers, () => shared, parallel);
