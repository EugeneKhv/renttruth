// City data core against a local HTTP simulator. No external requests.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import test, { after, before, beforeEach } from "node:test";
import { clientNetwork, createBlockApi } from "../src/lib/server/city-data/block-api.ts";
import { createCache, maxEntryBytes, MemoryCache } from "../src/lib/server/city-data/cache.ts";
import { readCityDataConfig } from "../src/lib/server/city-data/config.ts";
import { createContextLoader } from "../src/lib/server/city-data/context.ts";
import { createGateway } from "../src/lib/server/city-data/gateway.ts";
import { createBlockRegistry } from "../src/lib/server/city-data/registry.ts";
import { createBlockService } from "../src/lib/server/city-data/service.ts";

const bin = "1000001";
const hour = 3_600_000;
const row = { bin, legalstories: "6", legalclassa: "20", dobbuildingclass: "ELEVATOR", recordstatus: "Active" };
const secretToken = "test-secret-token";

let server;
let base;
let received = [];
let respond;

const send = (response, status, body, headers = {}) => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
};
const ok = rows => (request, response) => send(response, 200, rows,
  { "X-SODA2-Truth-Last-Modified": "Tue, 01 Dec 2026 20:26:45 GMT" });

before(async () => {
  server = createServer((request, response) => {
    received.push({ url: new URL(request.url, "http://simulator"), headers: request.headers });
    respond(request, response);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  received = [];
  respond = ok([row]);
});

const simulatorFetch = (url, init) => fetch(base + url.pathname + url.search, init);

function setup(options = {}) {
  const clock = { time: Date.parse("2026-12-10T12:00:00Z") };
  const now = () => clock.time;
  const logs = [];
  const log = (event, details) => logs.push({ event, details });
  const gateway = createGateway({
    fetch: simulatorFetch, now, timeoutMs: 300, retryDelayMs: 1, ...options.gateway,
  });
  const blocks = createBlockRegistry({ gateway, appTokens: options.appToken ? { "data.cityofnewyork.us": options.appToken } : undefined });
  const buildings = new Map([[bin, {
    bin, baseBbl: "1000000001", mapPlutoBbl: null, coordinates: null, address: null,
  }]]);
  const cache = createCache({ store: options.store, now, log });
  const service = createBlockService({
    blocks, cache, now, log,
    loadContext: options.loadContext ?? (async id => buildings.get(id) ?? null),
    cacheAllowed: options.cacheAllowed ?? (() => true),
    crawl: options.crawl,
    clientConcurrency: options.clientConcurrency,
    failurePauseMs: options.failurePauseMs ?? 0,
    operationTimeoutMs: options.operationTimeoutMs,
  });
  const get = (extra = {}) => service.getBlock({ bin, block: "hpd-building-facts", mode: "load", ...extra });
  const addBuilding = id => buildings.set(id, { ...buildings.get(bin), bin: id });
  return { service, get, clock, logs, buildings, addBuilding, blocks, cache };
}

test("success returns the contract, allow-listed fields only, and a catalog-built query", async () => {
  respond = ok([{ ...row, ownername: "Private Person", apartment: "4B" }]);
  const { get } = setup({ appToken: secretToken });
  const outcome = await get();
  assert.equal(outcome.httpStatus, 200);
  const { envelope } = outcome;
  assert.deepEqual([envelope.status, envelope.scope, envelope.version], ["ok", "building", 1]);
  assert.equal(envelope.sourceUpdatedAt, "2026-12-01T20:26:45.000Z");
  assert.equal(envelope.retrievedAt, "2026-12-10T12:00:00.000Z");
  assert.deepEqual(envelope.coverage, { state: "complete", reason: null, from: null, to: null, recordCount: 1 });
  assert.equal(envelope.source.datasets[0].id, "kj4p-ruqc");
  assert.deepEqual(envelope.data.records[0], {
    stories: 6, classAUnits: 20, classBUnits: null, buildingClass: "ELEVATOR",
    managementProgram: null, lifecycle: null, recordStatus: "Active",
  });
  const [{ url, headers }] = received;
  assert.equal(url.pathname, "/resource/kj4p-ruqc.json");
  assert.equal(url.searchParams.get("$where"), `bin='${bin}'`);
  assert.equal(url.searchParams.get("$limit"), "51", "the register request is shared by four blocks; each block slices to its own limit");
  assert.equal(headers["x-app-token"], secretToken);
  assert.doesNotMatch(JSON.stringify(outcome), /Private Person|4B|test-secret-token/);
});

test("empty, partial and not applicable are different answers", async () => {
  respond = ok([]);
  const empty = (await setup().get()).envelope;
  assert.deepEqual([empty.status, empty.coverage.state, empty.data.records.length], ["empty", "complete", 0]);

  respond = ok(Array.from({ length: 11 }, () => row));
  const partial = (await setup().get()).envelope;
  assert.deepEqual([partial.status, partial.coverage.state, partial.coverage.reason, partial.data.records.length],
    ["partial", "partial", "truncated", 10]);

  const app = setup();
  app.blocks.get("hpd-building-facts").adapter.subjectKey = () => null;
  received = [];
  const missing = (await app.get()).envelope;
  assert.deepEqual([missing.status, missing.coverage.state, missing.coverage.reason],
    ["not_applicable", "none", "no_identifier"]);
  assert.equal(received.length, 0);
});

for (const [name, handler] of [
  ["non-array body", (request, response) => send(response, 200, { error: true })],
  ["wrong building in a row", ok([{ ...row, bin: "1000009" }])],
  ["changed field type", ok([{ ...row, legalstories: 6 }])],
  ["unknown column (HTTP 400)", (request, response) => send(response, 400, { message: "no such column" })],
  ["invalid JSON", (request, response) => send(response, 200, "<html>")],
]) {
  test(`source schema change is unavailable, never empty: ${name}`, async () => {
    respond = handler;
    const app = setup({ appToken: secretToken });
    const outcome = await app.get();
    assert.equal(outcome.httpStatus, 503);
    assert.deepEqual([outcome.envelope.status, outcome.envelope.coverage.reason, outcome.envelope.data],
      ["unavailable", "source_error", null]);
    assert.equal(received.length, 1, "schema errors are not retried");
    assert.equal(app.logs[0].details.kind, "schema");
    assert.doesNotMatch(JSON.stringify([app.logs, outcome]), /test-secret-token|bin=|resource/);
  });
}

test("timeouts and oversized responses are bounded", async () => {
  respond = () => {};
  const slow = setup({ gateway: { timeoutMs: 50 } });
  assert.equal((await slow.get()).envelope.status, "unavailable");
  assert.equal(slow.logs[0].details.kind, "timeout");

  for (const headers of [{}, { "Content-Length": "5000" }]) {
    respond = (request, response) => send(response, 200, "x".repeat(5000), headers);
    const large = setup({ gateway: { maxResponseBytes: 1_000 } });
    assert.equal((await large.get()).envelope.status, "unavailable");
    assert.equal(large.logs[0].details.kind, "too_large");
  }
});

test("an unreachable source is unavailable", async () => {
  const app = setup({ gateway: { fetch: () => Promise.reject(new TypeError("fetch failed")) } });
  assert.equal((await app.get()).httpStatus, 503);
  assert.equal(app.logs[0].details.kind, "network");
});

for (const status of [502, 503, 504]) {
  test(`HTTP ${status} is retried once and then recovers`, async () => {
    respond = (request, response) => received.length === 1 ? send(response, status, {}) : ok([row])(request, response);
    assert.equal((await setup().get()).envelope.status, "ok");
    assert.equal(received.length, 2);
  });
}

test("retries are limited", async () => {
  respond = (request, response) => send(response, 503, {});
  assert.equal((await setup().get()).envelope.status, "unavailable");
  assert.equal(received.length, 2);
});

test("a long Retry-After on HTTP 429 is not waited for and pauses the source", async () => {
  respond = (request, response) => send(response, 429, {}, { "Retry-After": "120" });
  const app = setup();
  const first = await app.get();
  assert.deepEqual([first.httpStatus, first.retryAfterSeconds, received.length], [503, 120, 1]);
  app.addBuilding("1000002");
  respond = ok([{ ...row, bin: "1000002" }]);
  app.clock.time += 60_000;
  assert.equal((await app.get({ bin: "1000002" })).envelope.status, "unavailable");
  assert.equal(received.length, 1, "no request while the source asked us to wait");
  app.clock.time += 61_000;
  assert.equal((await app.get({ bin: "1000002" })).envelope.status, "ok");
});

test("the circuit breaker opens after consecutive failures and closes after a probe", async () => {
  respond = (request, response) => send(response, 500, {});
  const app = setup({ gateway: { maxAttempts: 1, breakerThreshold: 2, breakerOpenMs: 1_000 } });
  await app.get();
  await app.get();
  await app.get();
  assert.equal(received.length, 2);
  assert.equal(app.logs.at(-1).details.kind, "circuit_open");
  app.clock.time += 1_001;
  respond = ok([row]);
  assert.equal((await app.get()).envelope.status, "ok");
});

test("a failed subject is not requested again immediately", async () => {
  respond = (request, response) => send(response, 500, {});
  const app = setup({ failurePauseMs: 10_000, gateway: { maxAttempts: 1 } });
  await app.get();
  await app.get();
  assert.equal(received.length, 1);
});

test("identical concurrent requests share one external request", async () => {
  respond = (request, response) => setTimeout(() => ok([row])(request, response), 40);
  const { get } = setup();
  const outcomes = await Promise.all(Array.from({ length: 25 }, () => get()));
  assert.equal(received.length, 1);
  assert.ok(outcomes.every(outcome => outcome.envelope.status === "ok"));
});

test("giving up stops waiting but never repeats a request already in progress", async () => {
  let closed = 0;
  respond = (request, response) => {
    response.on("close", () => { if (!response.writableEnded) closed += 1; });
    setTimeout(() => response.destroyed || ok([row])(request, response), 400);
  };
  const app = setup({ gateway: { timeoutMs: 2_000 } });
  // A client that disconnects and retries in a loop.
  for (let number = 0; number < 5; number += 1) {
    const leaving = new AbortController();
    const outcome = app.get({ signal: leaving.signal });
    setTimeout(() => leaving.abort(), 8);
    assert.equal((await outcome).envelope.status, "unavailable");
  }
  assert.equal((await app.get()).envelope.status, "ok");
  assert.deepEqual([received.length, closed], [1, 0]);
});

test("abandoned requests leave the queue without reaching the source", async () => {
  respond = (request, response) => setTimeout(() => ok([row])(request, response), 60);
  const app = setup({ gateway: { perSourceConcurrency: 1 } });
  app.addBuilding("1000002");
  const first = app.get();
  const leaving = new AbortController();
  const second = app.get({ bin: "1000002", signal: leaving.signal });
  setTimeout(() => leaving.abort(), 15);
  assert.equal((await second).envelope.status, "unavailable");
  await first;
  assert.equal(received.length, 1);
});

test("one deadline covers the queue, retries and Retry-After", async () => {
  respond = (request, response) => send(response, 429, {}, { "Retry-After": "2" });
  const retried = setup({ gateway: { timeoutMs: 100 } });
  let started = Date.now();
  assert.equal((await retried.get()).envelope.status, "unavailable");
  assert.ok(Date.now() - started < 1_000, "Retry-After is not waited for past the deadline");
  assert.equal(received.length, 1);

  respond = () => {};
  received = [];
  const queued = setup({ gateway: { perSourceConcurrency: 1, timeoutMs: 100 } });
  queued.addBuilding("1000002");
  started = Date.now();
  const outcomes = await Promise.all([queued.get(), queued.get({ bin: "1000002" })]);
  assert.ok(Date.now() - started < 1_000);
  assert.ok(outcomes.every(outcome => outcome.envelope.status === "unavailable"));
  assert.equal(received.length, 1, "the queued request expired before it was sent");
});

test("one deadline also covers a hanging catalog and cache store", async () => {
  const never = () => new Promise(() => {});
  const keepAlive = setTimeout(() => {}, 5_000);
  const catalog = setup({ operationTimeoutMs: 80, loadContext: never });
  let started = Date.now();
  assert.deepEqual(await catalog.get(), { kind: "error", httpStatus: 503, error: "catalog_unavailable" });
  const cache = setup({ operationTimeoutMs: 80, store: { get: never, set: never, maintain: never } });
  const outcome = await cache.get();
  assert.equal(outcome.envelope.status, "unavailable");
  assert.ok(Date.now() - started < 1_000);
  clearTimeout(keepAlive);
});

test("block requests leave the shared catalog pool to the rest of the site", async () => {
  let active = 0;
  let most = 0;
  const app = setup({ loadContext: async () => {
    most = Math.max(most, active += 1);
    await new Promise(resolve => setTimeout(resolve, 10));
    active -= 1;
    return null;
  } });
  // Different buildings: several blocks of one building share a single catalog read (next test).
  const outcomes = await Promise.all(Array.from({ length: 60 }, (_, index) => app.get({ mode: "cached", bin: String(1000001 + index) })));
  assert.equal(most, 3);
  assert.equal(outcomes.filter(outcome => outcome.error === "catalog_unavailable").length, 60 - 3 - 32);
});

test("blocks of one building loaded together share one catalog read", async () => {
  let reads = 0;
  const app = setup({ loadContext: async () => {
    reads += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { bin: "1000001", baseBbl: "1000000001", mapPlutoBbl: null, coordinates: null, address: null };
  } });
  const outcomes = await Promise.all(Array.from({ length: 60 }, () => app.get({ mode: "cached" })));
  assert.equal(reads, 1);
  assert.equal(outcomes.filter(outcome => outcome.error === "catalog_unavailable").length, 0);
  assert.equal((await app.get({ mode: "cached" }).then(() => reads)), 2, "a later request reads the catalog again, so unpublishing is immediate");
});

test("a bot with a forged Origin is held by budgets while the ready cache stays available", async () => {
  respond = (request, response) => ok([{ ...row,
    bin: new URL(request.url, "http://x").searchParams.get("$where").slice(5, 12) }])(request, response);
  const app = setup({ crawl: { buildingsPerClient: 100, buildingsTotal: 5 }, gateway: { requestsPerDay: 4 } });
  const api = createBlockApi({ service: app.service, origin: "https://renttruth.test", now: () => app.clock.time });
  const call = (id, ip, method = "POST") => api(new Request(
    "https://renttruth.test/api/buildings/" + id + "/blocks/hpd-building-facts",
    { method, headers: { origin: "https://renttruth.test", "x-real-ip": ip } }),
  { bin: id, block: "hpd-building-facts" });
  const statuses = [];
  for (let number = 1; number <= 40; number += 1) {
    const id = String(1000000 + number);
    app.addBuilding(id);
    statuses.push((await call(id, "198.51.100." + number)).status); // a new address every time
  }
  assert.equal(received.length, 4, "the daily budget caps outbound requests");
  assert.deepEqual([...new Set(statuses)], [200, 429]);
  for (const method of ["GET", "POST"]) {
    const ready = await call("1000001", "198.51.100.200", method);
    assert.deepEqual([ready.status, (await ready.json()).status], [200, "ok"], method);
  }
  app.clock.time += 13 * hour; // expired, and a fresh budget window has not started yet
  const stale = await call("1000001", "198.51.100.201", "GET");
  assert.equal((await stale.json()).status, "stale");
});

test("IPv6 clients are limited per /64", () => {
  assert.equal(clientNetwork("2001:db8:1:2:aaaa::1"), clientNetwork("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"));
  assert.equal(clientNetwork("2001:db8::1"), "2001:db8:0:0::/64");
  assert.notEqual(clientNetwork("2001:db8:1:2::1"), clientNetwork("2001:db8:1:3::1"));
  assert.equal(clientNetwork("203.0.113.5"), "203.0.113.5");
  assert.equal(clientNetwork("::ffff:203.0.113.5"), "203.0.113.5");
  assert.equal(clientNetwork("64:ff9b::203.0.113.5"), "64:ff9b:0:0::/64");
});

test("personal data and raw source responses never reach the cache, logs or answers", async () => {
  const written = [];
  const store = { get: async () => null, set: async (...args) => { written.push(args); }, maintain: async () => {} };
  const personal = { ownername: "Private Person", apartment: "4B" };
  respond = ok([{ ...row, ...personal }]);
  const app = setup({ store });
  const good = await app.get();
  app.addBuilding("1000002");
  respond = ok([{ ...row, ...personal, bin: "1000002", legalstories: "Private Person" }]);
  const drifted = await app.get({ bin: "1000002" });
  respond = (request, response) => send(response, 500, personal);
  app.addBuilding("1000003");
  const failed = await app.get({ bin: "1000003" });
  assert.equal(written.length, 1);
  assert.deepEqual([drifted.envelope.status, failed.envelope.status], ["unavailable", "unavailable"]);
  assert.doesNotMatch(JSON.stringify([written, app.logs, good, drifted, failed]), /Private Person|4B|ownername/);
});

test("one client cannot take the shared queue: its share is capped and others are still served", async () => {
  let running = 0;
  let most = 0;
  respond = (request, response) => {
    most = Math.max(most, running += 1);
    const asked = new URL(request.url, "http://simulator").searchParams.get("$where").match(/\d+/)[0];
    setTimeout(() => { running -= 1; ok([{ ...row, bin: asked }])(request, response); }, 60);
  };
  const app = setup({ clientConcurrency: 2 });
  const ids = Array.from({ length: 8 }, (_, index) => String(1000100 + index));
  ids.forEach(id => app.addBuilding(id));
  const greedy = ids.slice(0, 6).map(id => app.get({ bin: id, client: "greedy" }));
  await new Promise(resolve => setTimeout(resolve, 5));
  const polite = await app.get({ bin: ids[6], client: "polite" });
  const outcomes = await Promise.all(greedy);
  assert.equal(polite.envelope.status, "ok", "another visitor is served while the greedy one is at its share");
  assert.equal(outcomes.filter(outcome => outcome.envelope.status === "ok").length, 2);
  assert.deepEqual(outcomes.filter(outcome => outcome.envelope.status !== "ok").map(outcome => [outcome.httpStatus, outcome.envelope.coverage.reason]),
    Array(4).fill([503, "busy"]));
  assert.ok(most <= 3, "the source saw the greedy client's two loads and the polite one");
  // Slots are released: the greedy client can load again afterwards.
  assert.equal((await app.get({ bin: ids[7], client: "greedy" })).envelope.status, "ok");
});

test("a full queue answers busy without calling the source", async () => {
  respond = (request, response) => setTimeout(() => ok([{ ...row,
    bin: new URL(request.url, "http://x").searchParams.get("$where").slice(5, 12) }])(request, response), 50);
  const app = setup({ gateway: { perSourceConcurrency: 1, queueLimit: 1 } });
  app.addBuilding("1000002");
  app.addBuilding("1000003");
  const outcomes = await Promise.all([bin, "1000002", "1000003"].map(id => app.get({ bin: id })));
  const busy = outcomes.filter(outcome => outcome.envelope.coverage.reason === "busy");
  assert.deepEqual([busy.length, busy[0].httpStatus, received.length], [1, 503, 2]);
});

test("TTL expiry refreshes; stale data is served only while allowed", async () => {
  const app = setup({ gateway: { maxAttempts: 1 } });
  await app.get();
  app.clock.time += 11 * hour;
  await app.get();
  assert.equal(received.length, 1);

  app.clock.time += 2 * hour;
  const expired = (await app.get({ mode: "cached" })).envelope;
  assert.deepEqual([expired.status, expired.coverage.reason], ["stale", "expired"]);
  assert.equal(received.length, 1);
  assert.equal((await app.get()).envelope.status, "ok");
  assert.equal(received.length, 2);

  app.clock.time += 13 * hour;
  respond = (request, response) => send(response, 503, {});
  const stale = await app.get();
  assert.deepEqual([stale.httpStatus, stale.envelope.status, stale.envelope.data.records.length], [200, "stale", 1]);

  app.clock.time += 7 * 24 * hour;
  const gone = (await app.get()).envelope;
  assert.deepEqual([gone.status, gone.data], ["unavailable", null]);
});

test("cached mode never performs an external request", async () => {
  const app = setup();
  const cold = (await app.get({ mode: "cached" })).envelope;
  assert.deepEqual([cold.status, cold.coverage.reason], ["unavailable", "not_loaded"]);
  assert.equal(received.length, 0);
});

test("a source without cache permission is neither read from nor written to the cache", async () => {
  const store = { get: async () => assert.fail("read"), set: async () => assert.fail("write"), maintain: async () => {} };
  const app = setup({ store, cacheAllowed: () => false });
  await app.get();
  app.clock.time += 25_000; // identical requests are shared only for a few seconds, never stored
  await app.get();
  assert.equal(received.length, 2);
  assert.equal((await app.get({ mode: "cached" })).envelope.coverage.reason, "not_loaded");

  const config = readCityDataConfig({});
  assert.equal(config.cacheAllowed("ny-open-data"), false, "Open NY terms are not confirmed: nothing is cached until the operator decides");
  assert.equal(config.cacheAllowed("nyc-open-data"), false, "assumed terms need a decision");
  assert.equal(config.cacheAllowed("ny-health-data"), false);
  assert.equal(config.cacheAllowed("fema-nfhl"), false);
  assert.equal(config.cacheAllowed("unknown"), false);
  assert.equal(config.enabledBlocks.size, 0);
  const opted = readCityDataConfig({
    RENTTRUTH_CITY_CACHE_UNVERIFIED_SOURCES: "nyc-open-data, fema-nfhl, ny-open-data",
    RENTTRUTH_CITY_CACHE_DISABLED_SOURCES: "ny-open-data",
  });
  assert.equal(opted.cacheAllowed("nyc-open-data"), true);
  assert.equal(opted.cacheAllowed("fema-nfhl"), true);
  assert.equal(opted.cacheAllowed("ny-open-data"), false);
});

test("a failing cache store degrades to memory", async () => {
  const failure = async () => { throw Object.assign(new Error("password=hunter2"), { code: "ECONNREFUSED" }); };
  const app = setup({ store: { get: failure, set: failure, maintain: failure } });
  assert.equal((await app.get()).envelope.status, "ok");
  assert.equal((await app.get()).envelope.status, "ok");
  assert.equal(received.length, 1);
  assert.deepEqual(app.logs, [{ event: "City cache store failure", details: { code: "ECONNREFUSED" } }]);
});

test("memory cache is bounded by entries, bytes and entry size, and drops expired entries", () => {
  const memory = new MemoryCache(2, 100);
  const entry = (payload, staleUntil = 1_000) => ({ payload, freshUntil: staleUntil, staleUntil });
  memory.set("a", entry("a".repeat(40)));
  memory.set("b", entry("b".repeat(40)));
  memory.get("a", 0);
  memory.set("c", entry("c".repeat(10)));
  assert.equal(memory.get("b", 0), null, "least recently used is evicted");
  assert.deepEqual(memory.size, { entries: 2, bytes: 50 });
  memory.set("d", entry("d".repeat(95)));
  assert.deepEqual(memory.size, { entries: 1, bytes: 95 });
  memory.set("e", entry("e".repeat(maxEntryBytes + 1)));
  assert.equal(memory.get("e", 0), null);
  assert.equal(memory.get("d", 1_000), null);
  assert.deepEqual(memory.size, { entries: 0, bytes: 0 });
});

test("invalid BINs, unknown blocks and unpublished buildings never reach a source", async () => {
  const app = setup();
  for (const invalid of ["", "1000000", "6000001", "100000", "1000001' OR '1'='1", 1000001]) {
    assert.deepEqual(await app.get({ bin: invalid }), { kind: "error", httpStatus: 400, error: "invalid_bin" });
  }
  for (const block of ["unknown", "../hpd-building-facts", "__proto__"]) {
    assert.equal((await app.get({ block })).httpStatus, 404);
  }
  assert.equal((await app.get({ bin: "1000002" })).httpStatus, 404);

  await app.get();
  app.buildings.delete(bin);
  assert.equal((await app.get({ mode: "cached" })).httpStatus, 404, "unpublishing hides cached data");
  assert.equal(received.length, 1);

  const broken = setup({ loadContext: async () => { throw new Error("db down"); } });
  assert.deepEqual(await broken.get(), { kind: "error", httpStatus: 503, error: "catalog_unavailable" });
});

test("the context loader reads only the publication view", async () => {
  const queries = [];
  const load = createContextLoader(async (sql, parameters) => {
    queries.push([sql, parameters]);
    return { rows: [{ bin, base_bbl: "1000000001", mappluto_bbl: null, latitude: 40.7, longitude: -74,
      primary_address: { houseNumber: "1", streetName: "Test Street", postalCode: "10001" } }] };
  });
  const context = await load(bin);
  assert.deepEqual(context.coordinates, { latitude: 40.7, longitude: -74 });
  assert.match(queries[0][0], /FROM public\.catalog_public_building_profiles\s+WHERE bin = \$1/);
  assert.deepEqual(queries[0][1], [bin]);
});

test("crawl limits count distinct buildings per client and in total", async () => {
  respond = (request, response) => ok([{ ...row,
    bin: new URL(request.url, "http://x").searchParams.get("$where").slice(5, 12) }])(request, response);
  const app = setup({ crawl: { buildingsPerClient: 2, buildingsTotal: 3 } });
  const ids = ["1000002", "1000003", "1000004", "1000005"];
  ids.forEach(app.addBuilding);
  const load = (id, client) => app.get({ bin: id, client });
  await load(bin, "a");
  await load("1000002", "a");
  const limited = await load("1000003", "a");
  assert.deepEqual([limited.httpStatus, limited.envelope.coverage.reason], [429, "limited"]);
  assert.ok(limited.retryAfterSeconds > 0);
  assert.equal((await load(bin, "a")).httpStatus, 200, "repeats are free");
  assert.equal((await load("1000003", "b")).httpStatus, 200);
  assert.equal((await load("1000004", "c")).httpStatus, 429, "total limit");
  assert.equal(received.length, 3);
});

test("the global request budget covers retries", async () => {
  respond = (request, response) => send(response, 503, {});
  const app = setup({ gateway: { requestsPerMinute: 1 } });
  const outcome = await app.get();
  assert.equal(received.length, 1);
  assert.equal(outcome.httpStatus, 429);
});

test("HTTP API: GET reads cache, POST loads, and client input is rejected", async () => {
  const app = setup({ appToken: secretToken });
  const api = createBlockApi({ service: app.service, origin: "https://renttruth.test", loadsPerClientPerMinute: 3 });
  const url = `https://renttruth.test/api/buildings/${bin}/blocks/hpd-building-facts`;
  const call = (init, query = "", params = { bin, block: "hpd-building-facts" }) =>
    api(new Request(url + query, init), params);
  const post = headers => call({ method: "POST", headers: { "x-real-ip": "203.0.113.5", ...headers } });
  const origin = { origin: "https://renttruth.test" };

  const cold = await call();
  assert.equal(cold.status, 200);
  assert.equal(cold.headers.get("cache-control"), "no-store");
  assert.equal((await cold.json()).coverage.reason, "not_loaded");
  assert.equal(received.length, 0);

  assert.equal((await post({})).status, 403);
  assert.equal((await post({ origin: "https://evil.test" })).status, 403);
  assert.equal((await post({ ...origin, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await call({ method: "POST", headers: origin }, "?$where=1")).status, 400);
  assert.equal((await call({}, "?lat=1")).status, 400);
  assert.equal((await post({ ...origin, "content-length": "5" })).status, 400);
  assert.equal(received.length, 0);

  const loaded = await post(origin);
  const text = await loaded.text();
  assert.equal(loaded.status, 200);
  assert.doesNotMatch(text + JSON.stringify([...loaded.headers]), /test-secret-token|203\.0\.113/);
  assert.equal((await (await call()).json()).status, "ok");

  await post(origin);
  await post(origin);
  const throttled = await post(origin);
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get("retry-after")) > 0);
});

test("the token and cache URL stay server-side", async () => {
  const directory = new URL("../src/", import.meta.url);
  const files = (await readdir(directory, { recursive: true })).filter(name => /\.tsx?$/.test(name));
  for (const name of files) {
    const source = await readFile(new URL(name.replaceAll("\\", "/"), directory), "utf8");
    if (/^["']use client["']/.test(source)) {
      assert.doesNotMatch(source, /city-data\/(?:runtime|registry|gateway|config)|SOCRATA|CITY_CACHE/, name);
    }
    assert.doesNotMatch(source, /NEXT_PUBLIC_\w*(?:SOCRATA|CITY)/, name);
  }
});
