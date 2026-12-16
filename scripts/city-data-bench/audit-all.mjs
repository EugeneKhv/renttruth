// Stage 8.1 audit: ALL city blocks of stages 3-7 (incl. NYPD) against real Socrata/FEMA with the DEFAULT limits.
// MODE=inventory  one building, blocks one by one: which external requests each block makes, duplicates between blocks.
// MODE=all        V visitors load every block through the page's two-wide queue (cold, then warm).
// MODE=gradual    V visitors reveal EIGHT sections each, one every 2.5 s, through the same queue (cold, then warm).
// MODE=greedy     V-1 normal visitors + one visitor that fires every block at once (no page queue); fairness.
// MODE=tabs      one aggressive client with four tabs (four buildings, same client key) + V-1 ordinary visitors; fairness of the shared budget.
// CACHE=default   cache allowed as configured (only reviewed datasets); CACHE=all: hypothetical, every source cacheable.
// V=1,4,8,16  PAUSE=75 (seconds between V levels so anonymous Socrata throttling does not pollute the next run).
// Needs --expose-gc for the memory figures. No database is touched; the cache is in memory only.
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const load = name => import(new URL(name, root).href);
const { createGateway } = await load("gateway.ts");
const { createBlockRegistry } = await load("registry.ts");
const { createBlockService } = await load("service.ts");
const { createCache } = await load("cache.ts");
const { readCityDataConfig } = await load("config.ts");
const { LoadQueue } = await import(new URL("../../src/lib/load-queue.ts", import.meta.url).href);

const mode = process.env.MODE ?? "all";
const levels = (process.env.V ?? "1,4,8,16").split(",").map(Number);
const pause = Number(process.env.PAUSE ?? 75);
const cacheMode = process.env.CACHE ?? "default";
const config = readCityDataConfig({});
const appTokens = process.env.TOKEN === "1" ? readCityDataConfig(process.env).appTokens : undefined; // never printed
globalThis.__statuses = {};
const cacheAllowed = cacheMode === "all" ? () => true : config.cacheAllowed;
const registry0 = createBlockRegistry({ gateway: createGateway({}) });
const allIds = (process.env.BLOCKS ?? [...registry0.keys()].join(",")).split(",");

async function soda(dataset, params) {
  const url = new URL(`https://data.cityofnewyork.us/resource/${dataset}.json`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return (await fetch(url, { signal: AbortSignal.timeout(60_000) })).json();
}
const points = [];
for (let i = 0; i < 20; i += 1) {
  const [reg] = await soda("tesw-yqqr", { $where: `boroid=${(i % 5) + 1} AND lastregistrationdate>'2025-06-01' AND bin>0`, $order: ":id", $limit: "1", $offset: String(500 + i * 61) });
  const bbl = `${reg.boroid}${String(reg.block).padStart(5, "0")}${String(reg.lot).padStart(4, "0")}`;
  const [row] = await soda("64uk-42ks", { $select: "latitude,longitude", $where: `bbl='${bbl}'` });
  points.push({ bin: String(reg.bin), bbl, latitude: Number(row.latitude), longitude: Number(row.longitude) });
}
const quantile = (values, q) => values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))] : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mem = () => { globalThis.gc?.(); const m = process.memoryUsage(); return { heapMB: Math.round(m.heapUsed / 1048576), rssMB: Math.round(m.rss / 1048576) }; };
const good = s => ["ok", "empty", "partial"].includes(s);

function makeService(visitors, log) {
  const gateway = createGateway({ ...(process.env.GW ? JSON.parse(process.env.GW) : {}), fetch: (url, init) => { log.requests += 1; log.urls.push(String(url)); log.onUrl?.(String(url)); return fetch(url, init).then(r => { const k = `${new URL(String(url)).host}:${r.status}`; globalThis.__statuses[k] = (globalThis.__statuses[k] ?? 0) + 1; return r; }); } });
  const byBin = new Map(points.map(point => [point.bin, point]));
  const registry = createBlockRegistry({ gateway, appTokens });
  return createBlockService({
    blocks: registry, cache: createCache(), cacheAllowed,
    loadContext: async bin => ({ bin, baseBbl: byBin.get(bin).bbl, mapPlutoBbl: byBin.get(bin).bbl, coordinates: { latitude: byBin.get(bin).latitude, longitude: byBin.get(bin).longitude }, address: null }),
    crawl: { buildingsPerClient: 1_000, buildingsTotal: 10_000 }, clientConcurrency: 3,
  });
}
const outcome = a => a.envelope?.status === "unavailable" ? `unavailable:${a.envelope.coverage.reason}` : a.envelope?.status ?? a.error;

if (mode === "inventory") {
  const log = { requests: 0, urls: [] };
  const service = makeService(1, log);
  const point = points[0];
  const rows = [];
  for (const block of allIds) {
    const start = log.urls.length;
    const t = Date.now();
    const answer = await service.getBlock({ bin: point.bin, block, mode: "load", client: "inv" });
    rows.push({ block, status: outcome(answer), ms: Date.now() - t, urls: log.urls.slice(start) });
  }
  const short = u => { const x = new URL(u); return `${x.host}${x.pathname.replace("/resource/", "/")}?${decodeURIComponent(x.search.slice(1)).replace(/\s+/g, " ").slice(0, 400)}`; };
  const all = new Map();
  for (const r of rows) for (const u of r.urls) { const k = short(u); all.set(k, [...(all.get(k) ?? []), r.block]); }
  const byDataset = new Map();
  for (const r of rows) for (const u of r.urls) { const x = new URL(u); const k = x.host + x.pathname.replace("/resource/", "/").replace(/\/query$/, ""); byDataset.set(k, [...(byDataset.get(k) ?? []), r.block]); }
  console.log(JSON.stringify({ total: log.requests, perBlock: rows.map(r => ({ block: r.block, status: r.status, ms: r.ms, requests: r.urls.length })) }, null, 1));
  for (const r of rows) for (const u of r.urls) console.log(`REQ ${r.block} :: ${short(u)}`);
  console.log("IDENTICAL-URL DUPLICATES:", JSON.stringify([...all].filter(([, b]) => b.length > 1)));
  console.log("SAME-DATASET (several blocks/requests):", JSON.stringify([...byDataset].filter(([, b]) => b.length > 1).map(([k, b]) => [k, b])));
  process.exit(0);
}

for (const visitors of levels) {
  const log = { requests: 0, urls: [] };
  const service = makeService(visitors, log);
  async function visit(index, wave, { greedy = false } = {}) {
    if (greedy === "tab") greedy = "tab";
    const { bin } = points[greedy === "tab" ? index.tab : index];
    const started = Date.now();
    const times = [], outcomes = [];
    const client = greedy === "tab" ? `${wave}-aggressive` : `${wave}-visitor-${index}`;
    const one = async block => { const a = await service.getBlock({ bin, block, mode: "load", client }); outcomes.push(outcome(a)); times.push(Date.now() - started); };
    if (greedy === true) { await Promise.all(allIds.map(one)); return { first: Math.min(...times), all: Math.max(...times), outcomes }; }
    const chosen = mode === "gradual" ? allIds.filter((_, i) => (i + index) % 3 === 0).slice(0, 8) : allIds;
    const queue = new LoadQueue(2);
    await Promise.all(chosen.map((block, i) => new Promise(resolve => setTimeout(() => queue.request({
      key: block, run: () => one(block), onState: s => { if (s.phase === "idle") resolve(); },
    }), mode === "gradual" ? i * 2500 : 0))));
    return { first: Math.min(...times), all: Math.max(...times), outcomes };
  }
  for (const wave of ["cold", "warm"]) {
    const before = log.requests, began = Date.now();
    const tasks = mode === "tabs"
      ? [...[0, 1, 2, 3].map(tab => visit({ tab }, wave, { greedy: "tab" })), ...Array.from({ length: visitors - 1 }, (_, i) => visit(4 + i, wave))]
      : Array.from({ length: visitors }, (_, index) => visit(index, wave, { greedy: mode === "greedy" && index === 0 && visitors > 1 }));
    const results = await Promise.all(tasks);
    const statuses = results.flatMap(r => r.outcomes);
    const normal = mode === "greedy" ? results.slice(1) : mode === "tabs" ? results.slice(4) : results;
    const tabResults = mode === "tabs" ? results.slice(0, 4).flatMap(r => r.outcomes) : [];
    console.log(JSON.stringify({
      mode, cacheMode, visitors, wave, externalRequests: log.requests - before, minuteBudget: `${log.requests}/${JSON.parse(process.env.GW ?? "{}").requestsPerMinute ?? 120}`, ...mem(), wallMs: Date.now() - began,
      blocksOk: `${statuses.filter(good).length}/${statuses.length}`,
      firstBlockMs: { p50: quantile(normal.map(r => r.first), 0.5), p95: quantile(normal.map(r => r.first), 0.95) },
      allBlocksMs: { p50: quantile(normal.map(r => r.all), 0.5), p95: quantile(normal.map(r => r.all), 0.95) },
      aggressiveTabs: mode === "tabs" ? { blocks: tabResults.length, ok: tabResults.filter(good).length } : undefined,
      normalOk: mode === "tabs" || mode === "greedy" ? `${normal.flatMap(r => r.outcomes).filter(good).length}/${normal.flatMap(r => r.outcomes).length}` : undefined,
      greedyAllMs: mode === "greedy" && visitors > 1 ? results[0].all : undefined,
      notOk: Object.fromEntries([...new Set(statuses.filter(s => !good(s)))].map(s => [s, statuses.filter(x => x === s).length])),
    }));
    if (wave === "cold" && visitors === levels[0]) globalThis.__first = true;
  }
  { const c = process.cpuUsage(); console.log("HTTP statuses so far:", JSON.stringify(globalThis.__statuses), "cpuSec:", ((c.user + c.system) / 1e6).toFixed(1), "peakRssMB:", Math.round(process.resourceUsage().maxRSS / 1024)); }
  if (visitors !== levels.at(-1)) await sleep(pause * 1000);
}
