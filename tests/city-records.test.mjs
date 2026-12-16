// Stage 4 blocks (DOB, 311, DOHMH rodents, HPD vacate orders and bedbug reports) against
// synthetic Socrata answers. No external requests.
import assert from "node:assert/strict";
import test from "node:test";
import { createCache } from "../src/lib/server/city-data/cache.ts";
import { readCityDataConfig } from "../src/lib/server/city-data/config.ts";
import { monthStart } from "../src/lib/server/city-data/dob-complaints.ts";
import { createGateway } from "../src/lib/server/city-data/gateway.ts";
import { nyc311CategoryRules } from "../src/lib/server/city-data/nyc311.ts";
import { createBlockRegistry } from "../src/lib/server/city-data/registry.ts";
import { createBlockService } from "../src/lib/server/city-data/service.ts";
import { nyc311Labels, rodentResultLabels } from "../src/lib/city-labels.ts";

const bin = "2000001";
const bbl = "2000010001";
const now = Date.parse("2026-12-10T12:00:00Z");
const register = { buildingid: "100", boroid: "2", block: "1", lot: "1", bin };
const personal = { apartment: "4B", respondent_name: "Private Person", violation_description: "REPAIR WALL AT APT 4B", email: "jane@example.test" };

const datasetKey = { "3h2n-5cm9": "bis", "6bgk-3dad": "ecb", "855j-jady": "now", "eabe-havv": "complaints", "tb8q-a3ar": "vacate",
  "erm2-nwe9": "r311", "p937-wjvj": "rodents", "wz6d-d3jb": "bedbugs", "kj4p-ruqc": "register" };

function setup(answers = {}, options = {}) {
  const requests = [];
  const data = { register: [register], bis: [], ecb: [], now: [], complaints: [], vacate: [], r311: [], rodents: [], bedbugs: [], ...answers };
  const fetch = async url => {
    requests.push(url);
    const answer = data[datasetKey[url.pathname.slice(10, 19)]];
    if (typeof answer === "number") return new Response("{}", { status: answer });
    return Response.json(answer, { headers: { "X-SODA2-Truth-Last-Modified": "Wed, 09 Dec 2026 00:00:00 GMT" } });
  };
  const context = options.context ?? { bin, baseBbl: bbl, mapPlutoBbl: bbl, coordinates: null, address: null };
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway: createGateway({ fetch, now: () => now, maxAttempts: 1 }), now: () => now }),
    cache: createCache({ now: () => now }),
    cacheAllowed: () => false,
    loadContext: async () => context,
    now: () => now, failurePauseMs: 0,
  });
  const load = async (block, mode = "load") => (await service.getBlock({ bin, block, mode })).envelope;
  return { requests, load, datasetRequests: dataset => requests.filter(url => url.pathname.includes(dataset)) };
}

const bis = (extra = {}) => ({ boro: "2", block: "00001", lot: "00001", violation_category: "V-DOB VIOLATION - ACTIVE",
  violation_type: "E-ELEVATOR                          ELEVATORREQUIRED", n: "2", first: "19930517", ...personal, ...extra });
const ecb = (extra = {}) => ({ boro: "2", block: "00001", lot: "0001", ecb_violation_status: "ACTIVE", hearing_status: "IN VIOLATION",
  severity: "CLASS - 1", violation_type: "Construction", n: "1", first: "20240101", ...personal, ...extra });
const safety = (extra = {}) => ({ bbl, violation_status: "Active", device_type: "Boiler", n: "3", first: "2025-01-02T00:00:00.000", ...personal, ...extra });

test("DOB violations stay in three datasets and are never added together", async () => {
  const app = setup({
    bis: [bis(), bis({ violation_category: "V*-DOB VIOLATION - DISMISSED", n: "4", first: "20230101" }),
      bis({ violation_category: "VH-VIOLATION HAZARDOUS - ACTIVE", n: "1" })],
    ecb: [ecb(), ecb({ ecb_violation_status: "RESOLVE", hearing_status: "DISMISSED", severity: "Non-Hazardous", n: "5" })],
    now: [safety(), safety({ violation_status: "Dismissed", n: "2" })],
  });
  const envelope = await app.load("dob-violations");
  assert.equal(app.requests.length, 3, "one request per dataset, no register lookup");
  const [first, second, third] = envelope.data.sources;
  assert.deepEqual([first.active, first.activeHazardous, first.oldestActiveIssued, first.closedInPeriod],
    [3, 1, "1993-05-17", [{ status: "Dismissed", count: 4 }]]);
  assert.deepEqual([second.active, second.activeHazardous, second.closedInPeriod], [1, 1, [{ status: "DISMISSED", count: 5 }]]);
  assert.deepEqual([third.active, third.activeHazardous, third.closedInPeriod], [3, null, [{ status: "Dismissed", count: 2 }]]);
  assert.deepEqual(first.activeByType[0], { type: "E-ELEVATOR", count: 3 });
  assert.equal("total" in envelope.data, false);
  assert.deepEqual(envelope.data.sources.map(source => source.closedBasis), ["disposition_or_issue", "issue", "issue"]);
  assert.equal(envelope.coverage.from, "2021-12-10");
});

test("DOB records on another tax lot are excluded and counted, DOB queries use only the BIN", async () => {
  const app = setup({
    bis: [bis({ lot: "00009", n: "7" })], ecb: [ecb({ block: "00002" })], now: [safety({ bbl: "2000020001", n: "6" })],
  });
  const { data, status } = await app.load("dob-violations");
  assert.deepEqual(data.sources.map(source => [source.active, source.excludedRecords]), [[0, 7], [0, 1], [0, 6]]);
  assert.equal(status, "empty");
  for (const url of app.requests) {
    assert.match(url.searchParams.get("$where"), /^bin='2000001' AND /);
    assert.doesNotMatch(url.searchParams.get("$select"), /description|remarks|respondent|house_number|street|unit|apartment/i);
  }
});

test("open DOB violations are kept at any age and closed ones are limited to five years", async () => {
  const app = setup();
  await app.load("dob-violations");
  assert.match(app.datasetRequests("3h2n-5cm9")[0].searchParams.get("$where"),
    /violation_category like '%ACTIVE%' OR disposition_date>='20211210' OR \(disposition_date IS NULL AND issue_date>='20211210'\)/);
  assert.match(app.datasetRequests("6bgk-3dad")[0].searchParams.get("$where"), /ecb_violation_status='ACTIVE' OR issue_date>='20211210'/);
  assert.match(app.datasetRequests("855j-jady")[0].searchParams.get("$where"), /violation_status='Active' OR violation_issue_date>='2021-12-10T00:00:00'/);
});

test("DOB complaints are counted by whole months and active ones at any age", async () => {
  assert.equal(monthStart("2021-12-10"), "2022-01-01");
  assert.equal(monthStart("2021-12-01"), "2021-12-01");
  assert.equal(monthStart("2021-11-30"), "2021-12-01");
  const app = setup({ complaints: [
    { status: "ACTIVE", year: "2012", month: "03", n: "2" }, { status: "CLOSED", year: "2021", month: "12", n: "9" },
    { status: "CLOSED", year: "2022", month: "01", n: "3" }, { status: "CLOSED", year: "2026", month: "02", n: "1", ...personal }] });
  const envelope = await app.load("dob-complaints");
  assert.deepEqual(envelope.data.active, [{ year: 2012, count: 2 }]);
  assert.deepEqual(envelope.data.closed, [{ year: 2026, count: 1 }, { year: 2022, count: 3 }]);
  assert.equal(envelope.coverage.from, "2022-01-01");
  assert.equal(app.requests.length, 1);
  assert.doesNotMatch(app.requests[0].searchParams.get("$select"), /complaint_category|unit|disposition/, "unexplained codes are not requested");
});

test("vacate orders never claim to be current and never leak other lots", async () => {
  const order = (extra = {}) => ({ vacate_order_number: "10", vacate_type: "Entire Building", primary_vacate_reason: "Fire Damage",
    vacate_effective_date: "2025-03-21T00:00:00.000", number_of_vacated_units: "4", bbl, ...personal, ...extra });
  const app = setup({ vacate: [order(), order({ vacate_order_number: "10" }),
    order({ vacate_order_number: "11", actual_rescind_date: "2026-01-05T00:00:00.000", vacate_type: "Partial" }),
    order({ vacate_order_number: "12", bbl: "2000020001" })] });
  const { data } = await app.load("hpd-vacate-orders");
  assert.equal(data.withoutRescindDate.length, 1, "a repeated order number counts once");
  assert.deepEqual(data.rescinded.map(item => [item.scope, item.rescinded]), [["partial", "2026-01-05"]]);
  assert.equal(data.excludedRecords, 1);
  assert.doesNotMatch(JSON.stringify(data), /current|active|in force/i);
  assert.match(app.requests[0].searchParams.get("$where"), /bin=2000001 AND \(actual_rescind_date IS NULL OR actual_rescind_date>='2021-12-10/);
});

test("311 describes the tax lot, in fixed categories, with agencies kept apart", async () => {
  const row = (extra = {}) => ({ category: "heat", agency: "HPD", status: "Closed", year: "2025", n: "4", ...extra });
  const app = setup({ r311: [row(), row({ status: "Open", n: "1" }), row({ category: "noise", agency: "NYPD", n: "9" }),
    row({ category: "noise", agency: "DEP", year: "2024", n: "2" })] });
  const envelope = await app.load("nyc311-lot-requests");
  assert.equal(envelope.scope, "lot");
  assert.equal(envelope.data.lot, bbl);
  const noise = envelope.data.categories.find(entry => entry.category === "noise");
  assert.deepEqual([noise.count, noise.agencies], [11, ["DEP", "NYPD"]]);
  assert.deepEqual(envelope.data.categories.find(entry => entry.category === "heat"), {
    category: "heat", agencies: ["HPD"], count: 5, open: 1, byYear: [{ year: 2025, count: 5 }] });
  const where = app.requests[0].searchParams.get("$where");
  assert.match(where, /^bbl='2000010001' AND created_date>='2021-12-10T00:00:00' AND /);
  assert.doesNotMatch(app.requests[0].searchParams.get("$select"), /descriptor|resolution|address|location|incident/i);
  for (const [category] of nyc311CategoryRules) assert.ok(nyc311Labels[category], category);
});

test("311 is not answered for a tax lot the catalog cannot settle", async () => {
  const app = setup({}, { context: { bin, baseBbl: bbl, mapPlutoBbl: "2000020002", coordinates: null, address: null } });
  const envelope = await app.load("nyc311-lot-requests");
  assert.equal(envelope.status, "not_applicable");
  assert.equal(app.requests.length, 0);
  const noLot = setup({}, { context: { bin, baseBbl: null, mapPlutoBbl: null, coordinates: null, address: null } });
  assert.equal((await noLot.load("nyc311-lot-requests")).status, "not_applicable");
});

test("an unknown 311 category is refused, not guessed", async () => {
  const app = setup({ r311: [{ category: "APT 4B NOISE", agency: "NYPD", status: "Closed", year: "2025", n: "1" }] });
  const envelope = await app.load("nyc311-lot-requests");
  assert.deepEqual([envelope.status, envelope.data], ["unavailable", null]);
});

test("rodent records report results as published and never read absence as freedom from rodents", async () => {
  const rows = [
    { bbl, result: "Passed", year: "2026", n: "3", last: "2026-09-01T10:00:00.000" },
    { bbl, result: "Failed for Rat Activity", year: "2025", n: "2", last: "2025-05-02T10:00:00.000" },
    { bbl, result: "Failed for Rat Activity and Other Reason", year: "2025", n: "1", last: "2025-06-02T10:00:00.000" },
    { bbl, result: "Bait applied", year: "2025", n: "4", last: "2025-06-09T10:00:00.000" },
    { bbl, result: "Something new", year: "2024", n: "1", last: "2024-01-01T10:00:00.000" },
    { bbl: "2000020001", result: "Failed for Rat Activity", year: "2026", n: "8", last: "2026-01-01T10:00:00.000" }];
  const app = setup({ rodents: rows });
  const { data } = await app.load("dohmh-rodents");
  assert.deepEqual([data.records, data.activeSigns, data.excludedRecords], [11, 3, 8]);
  assert.deepEqual([data.lastRecord, data.lastActiveSigns], ["2026-09-01", "2025-06-02"]);
  assert.deepEqual(data.byYear.find(item => item.year === 2025), { year: 2025, records: 7, activeSigns: 3 });
  assert.ok(data.byResult.some(item => item.result === "other"));
  for (const item of data.byResult) assert.ok(rodentResultLabels[item.result], item.result);
  const empty = await setup({ rodents: [] }).load("dohmh-rodents");
  assert.equal(empty.status, "empty");
  assert.equal(empty.data.activeSigns, 0);
  assert.deepEqual(empty.data.byResult, []);
  assert.match(app.requests[0].searchParams.get("$where"), /^bin='2000001' AND inspection_date>='2021-12-10T00:00:00'$/);
});

test("bedbug reports are owner filings: one per period, the latest wins, unverified buildings are excluded", async () => {
  const filing = (extra = {}) => ({ building_id: "100", of_dwelling_units: "12", infested_dwelling_unit_count: "2",
    eradicated_unit_count: "1", re_infested_dwelling_unit: "0", filing_date: "2025-12-01T00:00:00.000",
    filing_period_start_date: "2024-11-01T00:00:00.000", filling_period_end_date: "2025-10-31T00:00:00.000", ...personal, ...extra });
  const app = setup({ bedbugs: [filing(), filing({ filing_date: "2025-12-20T00:00:00.000", infested_dwelling_unit_count: "3" }),
    filing({ building_id: "999" }), filing({ filing_period_start_date: "2023-11-01T00:00:00.000", filling_period_end_date: "2024-10-31T00:00:00.000",
      infested_dwelling_unit_count: "0" })] });
  const { data } = await app.load("hpd-bedbugs");
  assert.deepEqual(data.filings.map(item => [item.periodEnd, item.infestedUnits, item.filedOn]),
    [["2025-10-31", 3, "2025-12-20"], ["2024-10-31", 0, "2025-12-01"]]);
  assert.equal(data.identity.excludedRecords, 1);
  assert.equal(app.requests.length, 2, "the register lookup and the filings");
  const conflict = await setup({ register: [{ ...register, lot: "9" }], bedbugs: [filing()] }).load("hpd-bedbugs");
  assert.deepEqual([conflict.data.identity.state, conflict.data.filings], ["conflict", null]);
  const none = await setup({ bedbugs: [] }).load("hpd-bedbugs");
  assert.deepEqual(none.data.filings, []);
});

test("every block fails alone: a failing source never changes another block", async () => {
  const app = setup({ bis: 503, complaints: [{ status: "CLOSED", year: "2026", month: "02", n: "1" }], rodents: 503 });
  const results = await Promise.all(["dob-violations", "dob-complaints", "dohmh-rodents", "hpd-vacate-orders"].map(block => app.load(block)));
  assert.deepEqual(results.map(item => item.status), ["unavailable", "ok", "unavailable", "empty"]);
  assert.equal(results[0].coverage.reason, "source_error", "unavailable is not the same as empty");
});

test("the new blocks are not cached unless the operator decides so, and the page never calls a source", async () => {
  const registry = createBlockRegistry({ gateway: createGateway({ fetch: async () => new Response("[]") }) });
  const stage4 = ["dob-violations", "dob-complaints", "hpd-vacate-orders", "nyc311-lot-requests", "dohmh-rodents", "hpd-bedbugs"];
  const config = readCityDataConfig({});
  for (const id of stage4) {
    const block = registry.get(id);
    assert.equal(block.cacheBasis, undefined, id);
    assert.equal(config.cacheAllowed(block.source.id, block.cacheBasis), false, id);
    assert.ok(block.source.datasets.every(item => /^https:\/\/data\.cityofnewyork\.us\/d\/[a-z0-9]{4}-[a-z0-9]{4}$/.test(item.url)), id);
  }
  const app = setup({ rodents: [{ bbl, result: "Passed", year: "2026", n: "1", last: "2026-01-01T00:00:00.000" }] });
  await app.load("dohmh-rodents");
  const before = app.requests.length;
  assert.equal((await app.load("dohmh-rodents", "cached")).coverage.reason, "not_loaded");
  assert.equal(app.requests.length, before);
});

test("a stage 4 view costs few requests", async () => {
  const app = setup();
  await Promise.all(["dob-violations", "dob-complaints", "hpd-vacate-orders", "nyc311-lot-requests", "dohmh-rodents", "hpd-bedbugs"]
    .map(block => app.load(block)));
  assert.equal(app.requests.length, 3 + 1 + 1 + 1 + 1 + 2);
});

test("no source text or personal field reaches any answer", async () => {
  const app = setup({
    bis: [bis()], ecb: [ecb()], now: [safety()],
    complaints: [{ status: "CLOSED", year: "2026", month: "02", n: "1", ...personal }],
    vacate: [{ vacate_order_number: "10", vacate_type: "Partial", primary_vacate_reason: "Fire Damage", bbl, ...personal }],
    r311: [{ category: "noise", agency: "NYPD", status: "Closed", year: "2025", n: "1", ...personal }],
    rodents: [{ bbl, result: "Passed", year: "2026", n: "1", last: "2026-01-01T00:00:00.000", ...personal }],
    bedbugs: [{ building_id: "100", of_dwelling_units: "5", infested_dwelling_unit_count: "0", eradicated_unit_count: "0",
      re_infested_dwelling_unit: "0", filing_date: "2025-12-01T00:00:00.000", filing_period_start_date: "2024-11-01T00:00:00.000",
      filling_period_end_date: "2025-10-31T00:00:00.000", ...personal }],
  });
  const all = await Promise.all(["dob-violations", "dob-complaints", "hpd-vacate-orders", "nyc311-lot-requests", "dohmh-rodents", "hpd-bedbugs"]
    .map(block => app.load(block)));
  assert.doesNotMatch(JSON.stringify(all), /4B|Private Person|REPAIR WALL|example\.test|apartment/);
});
