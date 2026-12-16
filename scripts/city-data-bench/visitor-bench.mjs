// Simulates V visitors at once, each opening all six stage 4 sections on a different building.
// REAL Socrata requests through the real service and gateway (default limits unless GW is set).
// A normal visitor runs its sections through the page's two-wide queue. GREEDY=1 makes visitor 0
// fire all six at once instead (a script or several tabs), to check that it cannot starve the others.
// Usage: [V=8] [GREEDY=1] [CAP=3] [GW='{"requestsPerMinute":100000}'] node visitor-bench.mjs sample.json
import fs from "node:fs";

const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const load = name => import(new URL(name, root).href);
const { createGateway } = await load("gateway.ts");
const { createBlockRegistry } = await load("registry.ts");
const { createBlockService } = await load("service.ts");
const { createCache } = await load("cache.ts");
const { LoadQueue } = await import(new URL("../../src/lib/load-queue.ts", import.meta.url).href);

const sample = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const visitors = Number(process.env.V ?? 8);
const blocks = ["dob-violations", "dob-complaints", "hpd-vacate-orders", "nyc311-lot-requests", "dohmh-rodents", "hpd-bedbugs"];
let requests = 0;
const gateway = createGateway({ fetch: (url, init) => { requests += 1; return fetch(url, init); }, ...(process.env.GW ? JSON.parse(process.env.GW) : {}) });
const byBin = new Map(sample.map(item => [item.bin, item]));
const service = createBlockService({
  blocks: createBlockRegistry({ gateway }), cache: createCache(), cacheAllowed: () => false,
  loadContext: async bin => ({ bin, baseBbl: byBin.get(bin).bbl, mapPlutoBbl: byBin.get(bin).bbl, coordinates: null, address: null }),
  crawl: { buildingsPerClient: 1_000, buildingsTotal: 10_000 },
  clientConcurrency: Number(process.env.CAP ?? 3),
});
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
};

async function visit(index) {
  const { bin } = sample[index];
  const started = Date.now();
  const times = [];
  const outcomes = [];
  const one = async block => {
    const answer = await service.getBlock({ bin, block, mode: "load", client: `visitor-${index}` });
    outcomes.push(answer.envelope?.status === "unavailable" ? `unavailable:${answer.envelope.coverage.reason}` : answer.envelope?.status ?? answer.error);
    times.push(Date.now() - started);
  };
  if (process.env.GREEDY === "1" && index === 0) {
    await Promise.all(blocks.map(one));
  } else {
    const queue = new LoadQueue(2);
    await Promise.all(blocks.map(block => new Promise(resolve => queue.request({
      key: block, run: () => one(block), onState: state => { if (state.phase === "idle") resolve(); },
    }))));
  }
  return { index, first: Math.min(...times), all: Math.max(...times), outcomes };
}

const began = Date.now();
const results = await Promise.all(Array.from({ length: visitors }, (_, index) => visit(index)));
const normal = results.filter(result => !(process.env.GREEDY === "1" && result.index === 0));
const statuses = list => list.flatMap(result => result.outcomes);
const good = list => statuses(list).filter(status => ["ok", "empty", "partial"].includes(status)).length;
console.log(JSON.stringify({
  visitors, greedy: process.env.GREEDY === "1", cap: Number(process.env.CAP ?? 3), budget: process.env.GW ?? "default 120/min",
  externalRequests: requests, wallMs: Date.now() - began,
  normalBlocksOk: `${good(normal)}/${statuses(normal).length}`,
  firstBlockMs: { median: percentile(normal.map(r => r.first), 0.5), p95: percentile(normal.map(r => r.first), 0.95) },
  allBlocksMs: { median: percentile(normal.map(r => r.all), 0.5), p95: percentile(normal.map(r => r.all), 0.95) },
  greedyBlocksOk: process.env.GREEDY === "1" ? `${good([results[0]])}/6` : undefined,
  notOk: [...new Set(statuses(results).filter(status => !["ok", "empty", "partial"].includes(status)))].sort(),
}));
