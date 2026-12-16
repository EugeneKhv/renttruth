// Loads the HPD blocks through the real service and gateway against the REAL Socrata endpoint.
// The catalog is replaced by the sample file and the cache is the in-memory one (no database).
// Phases: cold, warm cache; then two SIMULATED outages (fetch throws, clock moved forward).
// Usage: [N=25] [CONC=1] [GW='{"queueLimit":64}'] [SOCRATA_NYC_APP_TOKEN=...] node service-bench.mjs sample.json
import fs from "node:fs";

const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const load = name => import(new URL(name, root).href);
const { createGateway } = await load("gateway.ts");
const { createBlockRegistry } = await load("registry.ts");
const { createBlockService } = await load("service.ts");
const { createCache } = await load("cache.ts");

const sample = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const count = Number(process.env.N ?? 25);
const concurrency = Number(process.env.CONC ?? 1);
const token = process.env.SOCRATA_NYC_APP_TOKEN || undefined; // never printed
let requests = 0;
let offline = false;
let offset = 0;
const gateway = createGateway({
  fetch: async (url, init) => {
    requests += 1;
    if (offline) throw new TypeError("simulated outage");
    return fetch(url, init);
  },
  ...(process.env.GW ? JSON.parse(process.env.GW) : {}),
});
const now = () => Date.now() + offset;
const byBin = new Map(sample.map(item => [item.bin, item]));
const service = createBlockService({
  blocks: createBlockRegistry({ gateway, appTokens: token ? { "data.cityofnewyork.us": token } : undefined }),
  cache: createCache({ now }),
  cacheAllowed: (_source, basis) => Boolean(basis) || process.env.CACHE_ALL === "1",
  now,
  loadContext: async bin => ({ bin, baseBbl: byBin.get(bin).bbl, mapPlutoBbl: byBin.get(bin).bbl, coordinates: null, address: null }),
  crawl: { buildingsPerClient: 1_000, buildingsTotal: 10_000 },
});
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
};

async function phase(label, list) {
  const before = requests;
  const started = Date.now();
  const records = [];
  const queue = [...list];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const item = queue.shift();
      const t = Date.now();
      const answers = await Promise.all((process.env.BLOCKS ?? "hpd-violations,hpd-complaints").split(",").map(block =>
        service.getBlock({ bin: item.bin, block, mode: "load", client: `c${records.length % concurrency}` })));
      records.push({ ms: Date.now() - t, statuses: answers.map(answer => answer.envelope?.status ?? answer.error) });
    }
  }));
  const statuses = records.flatMap(record => record.statuses);
  const good = statuses.filter(status => ["ok", "empty", "partial"].includes(status)).length;
  console.log(JSON.stringify({
    label, concurrency, token: Boolean(token), buildings: list.length,
    blocksOk: `${good}/${statuses.length}`, stale: statuses.filter(status => status === "stale").length,
    medianMs: percentile(records.map(record => record.ms), 0.5), p95Ms: percentile(records.map(record => record.ms), 0.95),
    externalRequests: requests - before, wallMs: Date.now() - started,
    other: [...new Set(statuses.filter(status => !["ok", "empty", "partial", "stale"].includes(status)))],
  }));
}

const list = sample.slice(0, count);
await phase("cold (real Socrata)", list);
await phase("warm cache (no requests)", list);
offset = 25 * 3_600_000; offline = true;
await phase("SIMULATED outage, fresh expired", list.slice(0, 10));
offset = 8 * 24 * 3_600_000;
await phase("SIMULATED outage, older than 7 days", list.slice(0, 5));
