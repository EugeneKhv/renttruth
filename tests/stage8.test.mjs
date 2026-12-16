// Stage 8.2: shared requests, fair use of the shared request budget, Open NY cache status, security headers.
// Synthetic answers only; no external requests.
import assert from "node:assert/strict";
import test from "node:test";
import { createCache } from "../src/lib/server/city-data/cache.ts";
import { readCityDataConfig } from "../src/lib/server/city-data/config.ts";
import { createGateway, runAsClient } from "../src/lib/server/city-data/gateway.ts";
import { createBlockRegistry } from "../src/lib/server/city-data/registry.ts";
import { createBlockService } from "../src/lib/server/city-data/service.ts";
import { SourceError } from "../src/lib/server/city-data/errors.ts";
import { contentSecurityPolicy, securityHeaders } from "../src/lib/security-headers.ts";
import nextConfig from "../next.config.ts";

const bin = "3001011";
const lot = "3001860030";
const clock = { time: Date.parse("2026-12-16T12:00:00Z") };
const hpd = { bin, buildingid: "99", boroid: "3", block: "186", lot: "30", legalstories: "4", legalclassa: "7", legalclassb: "0", dobbuildingclass: "NEW LAW TENEMENT", managementprogram: "PVT", lifecycle: "Building", recordstatus: "Active" };
const pluto = { bbl: `${lot}.00000000`, yearbuilt: "1910", numfloors: "4", unitsres: "7", unitstotal: "8", numbldgs: "1", bldgclass: "C7" };

function setup() {
  const requests = [];
  const fetch = async url => {
    requests.push(url);
    const body = url.pathname.includes("kj4p-ruqc") ? [hpd] : url.pathname.includes("64uk-42ks") ? [pluto]
      : url.pathname.includes("tesw-yqqr") ? [{ registrationid: "5", bin, lastregistrationdate: "2026-01-01T00:00:00.000", registrationenddate: "2027-09-01T00:00:00.000" }] : [];
    return Response.json(body, { headers: { "X-SODA2-Truth-Last-Modified": "Mon, 14 Dec 2026 00:00:00 GMT" } });
  };
  const gateway = createGateway({ fetch, now: () => clock.time, maxAttempts: 1 });
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway, now: () => clock.time }), cache: createCache({ now: () => clock.time }), cacheAllowed: () => false,
    loadContext: async () => ({ bin, baseBbl: lot, mapPlutoBbl: lot, coordinates: { latitude: 40.68, longitude: -73.98 }, address: null }),
    now: () => clock.time, failurePauseMs: 0,
  });
  const load = async (block, client) => (await service.getBlock({ bin, block, mode: "load", client })).envelope;
  const registerRequests = () => requests.filter(url => url.pathname.includes("kj4p-ruqc"));
  return { requests, load, registerRequests };
}

test("the HPD register is read once for the four blocks that need it, and every block still gets its own answer", async () => {
  const app = setup();
  const blocks = ["hpd-building-facts", "hpd-violations", "building-characteristics", "building-registration"];
  const answers = {};
  for (const block of blocks) answers[block] = await app.load(block);
  assert.equal(app.registerRequests().length, 1, "one register request instead of four");
  assert.equal(answers["hpd-building-facts"].data.records[0].stories, 4);
  assert.equal(answers["building-characteristics"].data.building.stories, 4);
  assert.equal(answers["building-registration"].data.registered, true);
  assert.equal(answers["building-registration"].data.managementProgram ?? "PVT", "PVT");
  assert.notEqual(answers["hpd-violations"].status, "unavailable");
  // The shared answer is forgotten after a few seconds: a later view asks again.
  clock.time += 25_000;
  await app.load("hpd-building-facts");
  assert.equal(app.registerRequests().length, 2);
});

test("each block still judges completeness by its own row limit", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...hpd, buildingid: String(i) }));
  const gateway = createGateway({ fetch: async () => Response.json(rows), now: () => clock.time, maxAttempts: 1 });
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway, now: () => clock.time }), cache: createCache({ now: () => clock.time }), cacheAllowed: () => false,
    loadContext: async () => ({ bin, baseBbl: lot, mapPlutoBbl: lot, coordinates: null, address: null }), now: () => clock.time, failurePauseMs: 0,
  });
  const facts = (await service.getBlock({ bin, block: "hpd-building-facts", mode: "load" })).envelope;
  assert.equal(facts.status, "partial", "12 rows exceed the 10 this block accepts");
  assert.equal(facts.data.records.length, 10);
});

test("a visitor cannot spend the whole shared budget; others keep their share", async () => {
  let count = 0;
  const gateway = createGateway({ fetch: async () => { count += 1; return Response.json([]); }, now: () => clock.time, maxAttempts: 1 });
  const ask = (client, n) => runAsClient(client, () => gateway.getJson("nyc-open-data", new URL(`https://data.cityofnewyork.us/resource/aaaa-bbbb.json?x=${n}`), {}, new AbortController().signal, () => "ok"));
  const run = async (client, tries) => {
    let ok = 0, refused = 0;
    for (let n = 0; n < tries; n += 1) {
      try { await ask(client, `${client}${n}`); ok += 1; } catch (error) { assert.ok(error instanceof SourceError && error.kind === "budget"); refused += 1; assert.ok(error.retryAfterMs > 0); }
    }
    return { ok, refused };
  };
  assert.deepEqual(await run("aggressive", 200), { ok: 60, refused: 140 }, "at most half of the 120 per minute");
  assert.deepEqual(await run("second", 100), { ok: 30, refused: 70 }, "past its fair share a client only takes what is left after the reserve");
  assert.deepEqual(await run("ordinary", 30), { ok: 30, refused: 0 }, "an ordinary visitor still gets the full view");
  assert.equal(count, 120, "the shared budget stays 120 per minute");
  assert.equal((await run("late", 1)).refused, 1);
  clock.time += 61_000;
  assert.deepEqual(await run("aggressive", 10), { ok: 10, refused: 0 }, "the window rolls over");
});

test("callers that open the same section together share one external request", async () => {
  const app = setup();
  const results = await Promise.all(Array.from({ length: 3 }, () => app.load("building-energy", "same-client")));
  assert.ok(results.every(envelope => envelope.status !== "unavailable"));
  assert.equal(app.requests.filter(url => url.pathname.includes("5zyy-y8am")).length, 1);
});

test("Open NY is not confirmed: nothing is cached by default, and a permission still needs reviewed datasets", () => {
  const registry = createBlockRegistry({ gateway: createGateway({}) });
  const byDefault = readCityDataConfig({});
  for (const id of ["transit-nearby", "groceries-nearby"]) assert.equal(byDefault.cacheAllowed(registry.get(id).source.id, registry.get(id).cacheBasis), false, id);
  const permitted = readCityDataConfig({ RENTTRUTH_CITY_CACHE_UNVERIFIED_SOURCES: "ny-open-data" });
  for (const id of ["transit-nearby", "groceries-nearby"]) assert.equal(permitted.cacheAllowed(registry.get(id).source.id, registry.get(id).cacheBasis), true, id);
  assert.equal(permitted.cacheAllowed("ny-open-data", registry.get("groceries-nearby").cacheBasis.replace("9a8c-vfzj", "zzzz-zzzz")), false);
  assert.equal(permitted.cacheAllowed("ny-open-data", "dataset-review:2026-12-16:zzzz-zzzz"), false);
  // The HPD aggregate decision of the owner is unchanged.
  assert.equal(byDefault.cacheAllowed("nyc-open-data", registry.get("hpd-violations").cacheBasis), true);
});

test("security headers: no X-Powered-By, strict CSP with a nonce, no unsafe-inline for scripts, HSTS in production only", async () => {
  assert.equal(nextConfig.poweredByHeader, false);
  const policy = contentSecurityPolicy({}, "abc123");
  const script = policy.split("; ").find(part => part.startsWith("script-src"));
  assert.equal(script, "script-src 'self' 'nonce-abc123' 'strict-dynamic'");
  assert.ok(!/unsafe-inline|unsafe-eval/.test(policy.replace("style-src-attr 'unsafe-inline'", "")), "only inline style attributes are allowed");
  for (const part of ["default-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'", "worker-src 'self' blob:"]) assert.ok(policy.includes(part), part);
  assert.ok(!policy.includes("https:"), "no external origin while the map is off");
  const names = securityHeaders(true).map(header => header.key);
  for (const name of ["Strict-Transport-Security", "X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Permissions-Policy"]) assert.ok(names.includes(name), name);
  assert.ok(!securityHeaders(false).some(header => header.key === "Strict-Transport-Security"));
  const routed = await nextConfig.headers();
  assert.ok(routed.some(entry => entry.source === "/:path*"));
});

test("the CSP lists exactly the map origins the operator allowed, in connect-src and img-src only", () => {
  const environment = {
    RENTTRUTH_MAP: "style", RENTTRUTH_MAP_STYLE_URL: "https://tiles.example/style.json", RENTTRUTH_MAP_ATTRIBUTION: "© OpenStreetMap",
    RENTTRUTH_MAP_TERMS_CONFIRMED: "yes", RENTTRUTH_MAP_ALLOWED_ORIGINS: "https://tiles.example,https://cdn.example",
  };
  const policy = contentSecurityPolicy(environment, "n");
  const part = name => policy.split("; ").find(item => item.startsWith(name));
  assert.equal(part("connect-src"), "connect-src 'self' https://tiles.example https://cdn.example");
  assert.equal(part("img-src"), "img-src 'self' data: blob: https://tiles.example https://cdn.example");
  for (const name of ["script-src", "style-src ", "font-src", "default-src", "worker-src"]) assert.ok(!part(name).includes("https://"), name);
  // A bad entry turns the map off, so no origin is added.
  assert.ok(!contentSecurityPolicy({ ...environment, RENTTRUTH_MAP_ALLOWED_ORIGINS: "https://tiles.example,http://insecure.example" }, "n").includes("tiles.example"));
});

test("managing agents: only names that end in a legal form are published; everything doubtful is withheld and counted", async () => {
  const names = ["JANE ROE", "ROE, JANE", "JANE ROE REALTY", "ROE MANAGEMENT", "J ROE", "ACME HOLDINGS LLC", "BETA PROPERTIES INC.", "GAMMA L.L.C.", "DELTA CORP", "EPSILON REALTY LLP"];
  const fetch = async url => Response.json(url.pathname.includes("tesw-yqqr") ? [{ registrationid: "7", bin, lastregistrationdate: "2026-01-01T00:00:00.000", registrationenddate: "2027-01-01T00:00:00.000" }]
    : url.pathname.includes("feu5-w2e2") ? names.map(corporationname => ({ registrationid: "7", type: "Agent", corporationname })) : url.pathname.includes("kj4p-ruqc") ? [hpd] : []);
  const gateway = createGateway({ fetch, now: () => clock.time, maxAttempts: 1 });
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway, now: () => clock.time }), cache: createCache({ now: () => clock.time }), cacheAllowed: () => false,
    loadContext: async () => ({ bin, baseBbl: lot, mapPlutoBbl: lot, coordinates: null, address: null }), now: () => clock.time, failurePauseMs: 0,
  });
  const { data } = (await service.getBlock({ bin, block: "building-registration", mode: "load" })).envelope;
  // Three names are shown at most; every shown one ends in a legal form, and the 5 without one are counted, not named.
  assert.equal(data.agents.length, 3);
  assert.ok(data.agents.every(name => /(llc|l\.l\.c\.|inc\.?|corp)$/i.test(name)), data.agents.join("|"));
  assert.equal(data.agentsWithheld, 5);
  assert.ok(!/ROE|Roe/.test(JSON.stringify(data)));
});

test("client identity: NAT users and tabs share one budget, IPv6 is judged by /64, forged headers change nothing", async () => {
  const { createBlockApi } = await import("../src/lib/server/city-data/block-api.ts");
  const seen = [];
  const service = { getBlock: async ({ client }) => { seen.push(client); return { kind: "envelope", httpStatus: 200, envelope: { ok: true } }; } };
  const api = createBlockApi({ service, origin: "https://renttruth.example", loadsPerClientPerMinute: 1_000 });
  const post = headers => api(new Request("https://renttruth.example/api/buildings/1000000/blocks/hpd-building-facts", {
    method: "POST", headers: { origin: "https://renttruth.example", "sec-fetch-site": "same-origin", ...headers },
  }), { bin: "1000000", block: "hpd-building-facts" });
  await post({ "x-real-ip": "203.0.113.7" });                       // user 1 behind a NAT
  await post({ "x-real-ip": "203.0.113.7", "user-agent": "other" }); // user 2 (or a second tab) behind the same NAT
  await post({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.9", forwarded: "for=192.0.2.1", "x-client-ip": "192.0.2.2" });
  await post({ "x-real-ip": "2001:db8:1:2:aaaa::1" });
  await post({ "x-real-ip": "2001:db8:1:2:bbbb::9" });               // another address of the same /64
  await post({ "x-real-ip": "2001:db8:1:3::1" });                    // another /64
  assert.equal(new Set(seen.slice(0, 3)).size, 1, "NAT, tabs and forged forwarding headers are one client");
  assert.equal(seen[3], seen[4], "one IPv6 /64 is one client");
  assert.notEqual(seen[4], seen[5]);
  assert.notEqual(seen[0], seen[3]);
  assert.ok(seen.every(client => /^[A-Za-z0-9_-]{22}$/.test(client)), "only a hash is kept");
});

test("the budget tables stay bounded however many clients come, and a client's window recovers", async () => {
  const gateway = createGateway({ fetch: async () => Response.json([]), now: () => clock.time, maxAttempts: 1, requestsPerMinute: 1_000_000 });
  const go = (client, n) => runAsClient(client, () => gateway.getJson("nyc-open-data", new URL(`https://data.cityofnewyork.us/resource/aaaa-bbbb.json?x=${n}`), {}, new AbortController().signal, () => "ok", { shareMs: 1_000 }));
  for (let n = 0; n < 2_600; n += 1) await go(`client-${n}`, n);
  const stats = gateway.stats();
  assert.ok(stats.clients <= 2_000, `clients ${stats.clients}`);
  assert.ok(stats.shared <= 200, `shared ${stats.shared}`);
  // Recovery: a client at its limit can ask again after the window.
  const limited = createGateway({ fetch: async () => Response.json([]), now: () => clock.time, maxAttempts: 1 });
  const hit = n => runAsClient("one", () => limited.getJson("nyc-open-data", new URL(`https://data.cityofnewyork.us/resource/aaaa-bbbb.json?y=${n}`), {}, new AbortController().signal, () => "ok"));
  for (let n = 0; n < 60; n += 1) await hit(n);
  await assert.rejects(hit(60), error => error.kind === "budget");
  clock.time += 60_001;
  await hit(61);
});
