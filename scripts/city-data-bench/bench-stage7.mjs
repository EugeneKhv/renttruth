// Timing, request count, transferred bytes and memory of the stage 7 blocks against the real datasets (no token),
// and a page that opens all thirteen blocks (stage 6 and stage 7) two at a time.
// Usage: [N=30] node --expose-gc bench-stage7.mjs
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const { createGateway } = await import(new URL("gateway.ts", root).href);
const { createBlockRegistry } = await import(new URL("registry.ts", root).href);
const wanted = Number(process.env.N ?? 30);
const stage7 = ["building-characteristics", "building-registration", "building-energy", "building-permits", "environment-nearby", "flood-zone"];
const stage6 = ["transit-nearby", "parking-nearby", "schools-nearby", "childcare-nearby", "groceries-nearby", "healthcare-nearby", "parks-nearby"];
let requests = 0, bytes = 0;
const counting = async (url, init) => {
  requests += 1;
  const response = await fetch(url, init);
  bytes += Buffer.byteLength(await response.clone().text());
  return response;
};
const registry = () => createBlockRegistry({ gateway: createGateway({ fetch: counting, requestsPerMinute: 100_000 }) });
const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))];
async function soda(dataset, params) {
  const url = new URL(`https://data.cityofnewyork.us/resource/${dataset}.json`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return (await fetch(url, { signal: AbortSignal.timeout(60_000) })).json();
}
const buildings = [];
for (let i = 0; i < wanted; i += 1) {
  const [reg] = await soda("tesw-yqqr", { $where: `boroid=${(i % 5) + 1} AND lastregistrationdate>'2025-06-01' AND bin>0`, $order: ":id", $limit: "1", $offset: String(300 + i * 53) });
  const bbl = `${reg.boroid}${String(reg.block).padStart(5, "0")}${String(reg.lot).padStart(4, "0")}`;
  const [pluto] = await soda("64uk-42ks", { $select: "latitude,longitude", $where: `bbl='${bbl}'` });
  if (pluto?.latitude) buildings.push({ bin: String(reg.bin), baseBbl: bbl, mapPlutoBbl: bbl, coordinates: { latitude: Number(pluto.latitude), longitude: Number(pluto.longitude) }, address: null });
}
console.log(`Per block, ${buildings.length} buildings in 5 boroughs, one load at a time:`);
const shared = registry();
for (const id of stage7) {
  const times = [], failures = [];
  requests = 0; bytes = 0;
  for (const building of buildings) {
    const start = Date.now();
    try { await shared.get(id).adapter.load(building, AbortSignal.timeout(10_000)); times.push(Date.now() - start); } catch (error) { failures.push(error?.kind ?? String(error)); }
  }
  console.log(id.padEnd(26), `ok=${times.length}/${buildings.length}`, `median=${quantile(times, 0.5)} ms`, `p95=${quantile(times, 0.95)} ms`, `max=${Math.max(...times)} ms`,
    `requests/load=${(requests / buildings.length).toFixed(1)}`, `KB/load=${(bytes / buildings.length / 1024).toFixed(1)}`, failures.length ? `errors=${failures.join(",")}` : "");
}
async function page(ids, label) {
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  const pages = [];
  requests = 0; bytes = 0;
  for (const building of buildings.slice(0, 10)) {
    const app = registry();
    const start = Date.now();
    let first = 0, failed = 0;
    const queue = [...ids];
    await Promise.all([0, 1].map(async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        try { await app.get(id).adapter.load(building, AbortSignal.timeout(10_000)); } catch { failed += 1; }
        first ||= Date.now() - start;
      }
    }));
    pages.push({ first, all: Date.now() - start, failed });
  }
  global.gc?.();
  console.log(`${label}: first block median ${quantile(pages.map(p => p.first), 0.5)} ms; all ${ids.length} median ${quantile(pages.map(p => p.all), 0.5)} ms, p95 ${quantile(pages.map(p => p.all), 0.95)} ms, max ${Math.max(...pages.map(p => p.all))} ms; failed ${pages.reduce((s, p) => s + p.failed, 0)}/${pages.length * ids.length}; requests/page ${(requests / pages.length).toFixed(1)}; KB/page ${(bytes / pages.length / 1024).toFixed(0)}; heap growth ${((process.memoryUsage().heapUsed - before) / 1048576).toFixed(1)} MB`);
}
console.log("\nA page, two blocks at a time, ten buildings:");
await page(stage7, "stage 7 (6 blocks)");
await page([...stage6, ...stage7], "all (13 blocks)");
