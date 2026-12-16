// V simultaneous visitors, each opening all seven "Neighborhood & Amenities" blocks of a different building.
// REAL Socrata requests through the real service and gateway with the DEFAULT limits (minute budget 120, no token).
// Each visitor runs the blocks through the page's two-wide queue. Cache: in memory only (no database is touched),
// allowed exactly as the configuration allows it (only the reviewed Open NY datasets).
// Per V: a cold wave, then a warm wave (the same buildings again, same process) while the cache is fresh.
// Usage: [V=1,4,8,16] node visitor-amenities.mjs
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const load = name => import(new URL(name, root).href);
const { createGateway } = await load("gateway.ts");
const { createBlockRegistry } = await load("registry.ts");
const { createBlockService } = await load("service.ts");
const { createCache } = await load("cache.ts");
const { readCityDataConfig } = await load("config.ts");
const { LoadQueue } = await import(new URL("../../src/lib/load-queue.ts", import.meta.url).href);

const ids = ["transit-nearby", "parking-nearby", "schools-nearby", "childcare-nearby", "groceries-nearby", "healthcare-nearby", "parks-nearby"];
const levels = (process.env.V ?? "1,4,8,16").split(",").map(Number);
const config = readCityDataConfig({});

async function soda(params) {
  const url = new URL("https://data.cityofnewyork.us/resource/ji82-xba5.json");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return (await fetch(url, { signal: AbortSignal.timeout(60_000) })).json();
}
// 16 distinct points, spread over the five boroughs.
const points = [];
for (let i = 0; i < 16; i += 1) {
  const [row] = await soda({ $select: "latitude,longitude", $where: `borocode=${(i % 5) + 1} AND latitude > 40.4`, $order: ":id", $limit: "1", $offset: String(50 + i * 40) });
  points.push({ bin: String(1_001_000 + i), latitude: Number(row.latitude), longitude: Number(row.longitude) });
}
const quantile = (values, q) => values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))] : null;

for (const visitors of levels) {
  let requests = 0;
  const gateway = createGateway({ fetch: (url, init) => { requests += 1; return fetch(url, init); } });
  const byBin = new Map(points.slice(0, visitors).map(point => [point.bin, point]));
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway }), cache: createCache(),
    cacheAllowed: config.cacheAllowed,
    loadContext: async bin => ({ bin, baseBbl: null, mapPlutoBbl: null, coordinates: { latitude: byBin.get(bin).latitude, longitude: byBin.get(bin).longitude }, address: null }),
    crawl: { buildingsPerClient: 1_000, buildingsTotal: 10_000 }, clientConcurrency: 3,
  });
  async function visit(index, wave) {
    const { bin } = points[index];
    const started = Date.now();
    const times = [], outcomes = [];
    const queue = new LoadQueue(2);
    await Promise.all(ids.map(block => new Promise(resolve => queue.request({
      key: block,
      run: async () => {
        const answer = await service.getBlock({ bin, block, mode: "load", client: `${wave}-visitor-${index}` });
        outcomes.push(answer.envelope?.status === "unavailable" ? `unavailable:${answer.envelope.coverage.reason}` : answer.envelope?.status ?? answer.error);
        times.push(Date.now() - started);
      },
      onState: state => { if (state.phase === "idle") resolve(); },
    }))));
    return { first: Math.min(...times), all: Math.max(...times), outcomes };
  }
  for (const wave of ["cold", "warm"]) {
    const before = requests;
    const began = Date.now();
    const results = await Promise.all(Array.from({ length: visitors }, (_, index) => visit(index, wave)));
    const statuses = results.flatMap(result => result.outcomes);
    const good = statuses.filter(status => ["ok", "empty", "partial"].includes(status)).length;
    console.log(JSON.stringify({
      visitors, wave, externalRequests: requests - before, minuteBudgetUsed: `${requests}/120`, wallMs: Date.now() - began,
      blocksOk: `${good}/${statuses.length}`, firstBlockMs: { median: quantile(results.map(r => r.first), 0.5), p95: quantile(results.map(r => r.first), 0.95) },
      allBlocksMs: { median: quantile(results.map(r => r.all), 0.5), p95: quantile(results.map(r => r.all), 0.95) },
      notOk: Object.fromEntries([...new Set(statuses.filter(status => !["ok", "empty", "partial"].includes(status)))].map(status => [status, statuses.filter(s => s === status).length])),
    }));
  }
}
