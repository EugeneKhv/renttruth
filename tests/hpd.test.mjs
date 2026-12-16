// HPD blocks against synthetic Socrata answers. No external requests.
import assert from "node:assert/strict";
import test from "node:test";
import { createCache } from "../src/lib/server/city-data/cache.ts";
import { createGateway } from "../src/lib/server/city-data/gateway.ts";
import { complaintCategoryRules } from "../src/lib/server/city-data/hpd-complaints.ts";
import { hpdOrders, hpdOrderCategories } from "../src/lib/server/city-data/hpd-orders.ts";
import { createBlockRegistry } from "../src/lib/server/city-data/registry.ts";
import { readCityDataConfig } from "../src/lib/server/city-data/config.ts";
import { createBlockService } from "../src/lib/server/city-data/service.ts";
import { complaintCategoryLabels, openStatusLabels } from "../src/lib/hpd-labels.ts";

const bin = "2000001";
const bbl = "2000010001";
const now = Date.parse("2026-12-10T12:00:00Z");
const register = { buildingid: "100", boroid: "2", block: "1", lot: "1", bin };
// Fields a careless query could return; none of them may survive.
const personal = {
  apartment: "4B", novdescription: "REPAIR THE WALL AT APT 4B", ownername: "Private Person",
  status_description: "Tenant Jane Roe 212-555-0100", email: "jane@example.test",
};

const violationTotals = (extra = {}) => ({
  buildingid: "100", class: "C", violationstatus: "Open", currentstatusid: "2",
  certified: false, year: "2026", n: "1", ...personal, ...extra,
});
// One row of the merged request: the finest partition, as the source returns it.
const violationRow = (extra = {}) => ({
  buildingid: "100", own: true, class: "C", violationstatus: "Open", currentstatusid: "2", certified: false,
  year: "2026", ordernumber: "566", n: "1", first: "2026-01-02T00:00:00.000", last: "2026-02-03T00:00:00.000",
  ...personal, ...extra,
});
const violationGroup = (extra = {}) => ({
  buildingid: "100", violationstatus: "Open", class: "C", ordernumber: "566", n: "1",
  first: "2026-01-02T00:00:00.000", last: "2026-02-03T00:00:00.000", ...personal, ...extra,
});
const complaintTotals = (extra = {}) =>
  ({ building_id: "100", own: true, year: "2026", complaint_status: "CLOSE", n: "1", ...personal, ...extra });
const complaintCategory = (extra = {}) => ({ building_id: "100", category: "heat", n: "1", ...personal, ...extra });

function setup(answers = {}, options = {}) {
  const requests = [];
  const written = [];
  const logs = [];
  const data = {
    register: [register], violationRows: [], violationTotals: [], violationGroups: [], violationLot: [],
    complaintTotals: [], complaintCategories: [], ...answers,
  };
  const fetch = async url => {
    requests.push(url);
    const dataset = url.pathname.slice(10, 19);
    const select = url.searchParams.get("$select");
    const key = dataset === "kj4p-ruqc" ? "register"
      : dataset === "wvxf-dwi5"
        ? select.includes("AS own") ? "violationRows" : select.includes("certified") ? "violationTotals"
          : select.includes("ordernumber") ? "violationGroups" : "violationLot"
        : select.includes("AS category") ? "complaintCategories" : "complaintTotals";
    const wait = options.delays?.[dataset];
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    const answer = data[key];
    if (typeof answer === "number") return new Response("{}", { status: answer });
    return Response.json(answer, { headers: { "X-SODA2-Truth-Last-Modified":
      dataset === "kj4p-ruqc" ? "Mon, 02 Nov 2026 00:00:00 GMT" : "Wed, 09 Dec 2026 00:00:00 GMT" } });
  };
  const gateway = createGateway({ fetch, now: () => now, maxAttempts: 1, ...options.gateway });
  const store = { get: async () => null, set: async (...args) => { written.push(args); }, maintain: async () => {} };
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway, now: () => now }),
    cache: createCache({ store, now: () => now }),
    cacheAllowed: () => options.cache ?? false,
    loadContext: async () => ({ bin, baseBbl: bbl, mapPlutoBbl: null, coordinates: null, address: null }),
    now: () => now, failurePauseMs: 0,
    log: (event, details) => logs.push({ event, details }),
  });
  const load = async (block, mode = "load") => (await service.getBlock({ bin, block, mode })).envelope;
  return {
    requests, written, logs,
    violations: mode => load("hpd-violations", mode),
    complaints: mode => load("hpd-complaints", mode),
    where: (dataset, part) => requests.find(url => url.pathname.includes(dataset)
      && url.searchParams.get("$select").includes(part)).searchParams.get("$where"),
  };
}

test("a building without records is empty, with zeros only for a verified building", async () => {
  const app = setup();
  const [violations, complaints] = await Promise.all([app.violations(), app.complaints()]);
  assert.deepEqual([violations.status, complaints.status], ["empty", "empty"]);
  assert.deepEqual(violations.data.totals.open, { A: 0, B: 0, C: 0, I: 0, unknown: 0 });
  assert.equal(complaints.data.totals.complaints, 0);
  assert.deepEqual(complaints.coverage, { state: "complete", reason: null, from: "2021-12-10", to: "2026-12-10", recordCount: 0 });
  assert.equal(violations.sourceUpdatedAt, "2026-12-09T00:00:00.000Z", "the building register date is not claimed");
});

test("queries aggregate on the server, keep old open violations and exclude duplicates", async () => {
  const app = setup();
  await Promise.all([app.violations(), app.complaints()]);
  const violations = app.where("wvxf-dwi5", "certified");
  assert.match(violations, /^\(bin='2000001' OR \(bbl='2000010001' AND .*\)\) AND \(violationstatus='Open' OR \(violationstatus='Close' AND currentstatusdate>='2021-12-10/);
  const complaints = app.where("ygpa-z7cr", "AS category");
  assert.match(complaints, /^bin=2000001 AND received_date>='2021-12-10/);
  assert.match(complaints, /problem_duplicate_flag IS NULL OR problem_duplicate_flag!='Y'/);
  for (const url of app.requests.filter(url => !url.pathname.includes("kj4p"))) {
    const select = url.searchParams.get("$select");
    assert.match(select, /count\(distinct (violationid|complaint_id)\)/, "repeated rows count once");
    assert.doesNotMatch(select, /\*|apartment|description|story|unit/i);
  }
});

test("a lot with several buildings never lends records to another building", async () => {
  const app = setup({
    violationRows: [violationRow({ n: "5" }), violationRow({ own: false, n: "3" })],
    complaintTotals: [complaintTotals(), complaintTotals({ own: false, n: "2" })],
  });
  const [violations, complaints] = await Promise.all([app.violations(), app.complaints()]);
  for (const url of app.requests.filter(url => !url.pathname.includes("kj4p"))) {
    const where = url.searchParams.get("$where");
    if (!where.includes("bbl=")) assert.match(where, /^bin=/);
    else assert.match(where, /\(bin IS NULL OR bin in\('?1000000'?,.*'?5000000'?\)\)/);
  }
  assert.deepEqual(violations.data.lotOnly, { open: 3, closed: 0 });
  assert.equal(violations.data.totals.open.C, 5, "lot records are not added to the building");
  assert.equal(complaints.data.lotOnly, 2);
  assert.equal(complaints.data.totals.complaints, 1, "lot records are not added to the building");
});

test("conflicting identifiers are never attributed", async () => {
  const otherLot = setup({ register: [{ ...register, lot: "9" }], violationRows: [violationRow({ n: "4" })],
    complaintTotals: [complaintTotals({ n: "7" })] });
  for (const envelope of [await otherLot.violations(), await otherLot.complaints()]) {
    assert.deepEqual([envelope.data.identity.state, envelope.data.totals, envelope.data.identity.excludedRecords],
      ["conflict", null, envelope.block === "hpd-violations" ? 4 : 7]);
  }
  const unknownBuilding = setup({ violationRows: [violationRow(), violationRow({ buildingid: "999", n: "8" })] });
  const { data } = await unknownBuilding.violations();
  assert.deepEqual([data.identity.excludedRecords, data.totals.open.C, data.groups.length], [8, 1, 1]);

  const absent = await setup({ register: [] }).complaints();
  assert.deepEqual([absent.data.identity.state, absent.data.totals], ["no_hpd_record", null]);
});

test("classes, informational notices and outcomes of closed violations stay apart", async () => {
  const app = setup({
    violationRows: [
      violationRow({ n: "900", first: "1998-03-04T00:00:00.000" }),
      violationRow({ class: "B", currentstatusid: "21", year: "1999", n: "2" }),
      violationRow({ class: "I", currentstatusid: "27", n: "6" }),
      violationRow({ class: "A", violationstatus: "Close", currentstatusid: "19", certified: true, n: "3" }),
      violationRow({ class: "A", violationstatus: "Close", currentstatusid: "19", year: "2024", n: "4" }),
      violationRow({ class: "C", violationstatus: "Close", currentstatusid: "9", n: "5" }),
      violationRow({ class: "C", violationstatus: "Close", currentstatusid: "11", n: "1" }),
    ],
  });
  const { data, coverage } = await app.violations();
  assert.deepEqual(data.totals.open, { A: 0, B: 2, C: 900, I: 6, unknown: 0 });
  assert.deepEqual(data.totals.closed, { A: 7, B: 0, C: 6, I: 0, unknown: 0 });
  assert.equal(data.totals.openStatuses.length, 2);
  assert.deepEqual(data.totals.closedOutcomes,
    { closed_after_certification: 3, closed_without_certification: 4, dismissed: 5, other_status: 1 });
  assert.deepEqual(data.totals.closedByYear, [{ year: 2026, count: 9 }, { year: 2024, count: 4 }]);
  assert.deepEqual(data.totals.openStatuses, [{ status: "awaiting", count: 900 }, { status: "not_complied", count: 2 }]);
  assert.equal(coverage.recordCount, 921);
  assert.equal(data.groups[0].firstInspected, "1998-03-04", "an old open violation is shown");
});

test("unknown classes, statuses, orders and categories are labelled, not guessed", async () => {
  const app = setup({
    violationRows: [violationRow({ class: "Z", currentstatusid: "999", ordernumber: "99999" }),
      violationRow({ class: "Z", currentstatusid: "999", ordernumber: "toString" })],
    complaintTotals: [complaintTotals({ complaint_status: "PENDING" })],
    complaintCategories: [complaintCategory({ category: "unrecognized" })],
  });
  const violations = await app.violations();
  assert.equal(violations.data.totals.open.unknown, 2);
  assert.deepEqual(violations.data.totals.openStatuses, [{ status: "unknown", count: 2 }]);
  assert.deepEqual(violations.data.groups.map(group => [group.category, group.description, group.count]),
    [["Not categorized", null, 2]]);
  const complaints = await app.complaints();
  assert.deepEqual(complaints.data.totals.byStatus, { open: 0, closed: 0, unknown: 1 });
  assert.equal(complaints.data.totals.byCategory[0].category, "unrecognized");

  const raw = await setup({ complaintCategories: [complaintCategory({ category: "APT 4B LEAK" })] }).complaints();
  assert.deepEqual([raw.status, raw.data], ["unavailable", null], "source text is never accepted as a category");
});

test("one complaint with several problems counts once but in each category", async () => {
  const app = setup({
    complaintTotals: [complaintTotals({ n: "2" }), complaintTotals({ year: "2023", complaint_status: "OPEN" })],
    complaintCategories: [complaintCategory({ n: "3" }), complaintCategory({ category: "mold", n: "2" })],
  });
  const { data } = await app.complaints();
  assert.equal(data.totals.complaints, 3);
  assert.equal(data.totals.byCategory.reduce((sum, row) => sum + row.count, 0), 5);
  assert.deepEqual(data.totals.byYear, [{ year: 2026, count: 2 }, { year: 2023, count: 1 }]);
});

test("a building too large for one answer falls back to coarser requests; truncation there is partial", async () => {
  const many = Array.from({ length: 3001 }, (_, index) => violationRow({ ordernumber: String(index + 1) }));
  const coarse = setup({ violationRows: many, violationTotals: [violationTotals({ n: "7" })],
    violationGroups: [violationGroup({ n: "7" })] });
  const exact = await coarse.violations();
  assert.deepEqual([exact.status, exact.data.totals.open.C, coarse.requests.length], ["ok", 7, 5]);

  const app = setup({ violationRows: many, violationGroups: Array.from({ length: 3001 },
    (_, index) => violationGroup({ ordernumber: String(index + 1) })) });
  const envelope = await app.violations();
  assert.deepEqual([envelope.status, envelope.coverage.state, envelope.coverage.reason], ["partial", "partial", "truncated"]);
});

test("a building view takes four requests: one shared register lookup, one for violations, two for complaints", async () => {
  const app = setup({ violationRows: [violationRow()], complaintTotals: [complaintTotals()],
    complaintCategories: [complaintCategory()] });
  await Promise.all([app.violations(), app.complaints()]);
  const datasets = app.requests.map(url => url.pathname.slice(10, 19)).sort();
  assert.deepEqual(datasets, ["kj4p-ruqc", "wvxf-dwi5", "ygpa-z7cr", "ygpa-z7cr"]);
});

test("a failed register lookup never leaves an unhandled rejection while the violations request is still running", async () => {
  // Original defect: the register lookup was started first and awaited only after the (slower)
  // violations request, so its rejection had no handler for the whole time in between.
  // The register answers 503 at once; the violations request takes 30 ms.
  const rejections = [];
  const record = reason => rejections.push(reason);
  process.on("unhandledRejection", record);
  try {
    const app = setup({ register: 503, violationRows: [violationRow()] }, { delays: { "wvxf-dwi5": 30 } });
    const envelope = await app.violations();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(envelope.status, "unavailable");
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", record);
  }
});

test("a full queue answers busy, not an error, and leaves nothing waiting", async () => {
  const app = setup({ violationRows: [violationRow()] }, { gateway: { perSourceConcurrency: 1, queueLimit: 0 } });
  const envelope = await app.violations();
  assert.equal(envelope.status, "unavailable");
  assert.equal(envelope.coverage.reason, "busy");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(app.requests.length <= 1, "no request waits behind the full queue");
});

test("a failure in one block never changes the other", async () => {
  const violationsDown = setup({ violationRows: 503, complaintTotals: [complaintTotals()], complaintCategories: [complaintCategory()] });
  const [v1, c1] = await Promise.all([violationsDown.violations(), violationsDown.complaints()]);
  assert.deepEqual([v1.status, c1.status], ["unavailable", "ok"]);
  const complaintsDown = setup({ violationRows: [violationRow()], complaintTotals: 503 });
  const [v2, c2] = await Promise.all([complaintsDown.violations(), complaintsDown.complaints()]);
  assert.deepEqual([v2.status, c2.status], ["ok", "unavailable"]);
  assert.equal(v2.data.totals.open.C, 1);
});

test("a block that is already cached is still served when the request budget is spent", async () => {
  const app = setup({ violationRows: [violationRow()], complaintTotals: [complaintTotals()],
    complaintCategories: [complaintCategory()] }, { cache: true, gateway: { requestsPerMinute: 2 } });
  assert.equal((await app.violations()).status, "ok"); // register + violations: the whole budget
  const spent = app.requests.length;
  const complaints = await app.complaints();
  assert.deepEqual([complaints.status, complaints.coverage.reason], ["unavailable", "limited"]);
  assert.equal((await app.violations()).status, "ok", "a loading request answers from the cache");
  assert.equal((await app.violations("cached")).status, "ok");
  assert.equal(app.requests.length, spent, "nothing was requested once the budget was spent");
});

test("failed and refused requests leave no slot or waiter behind", async () => {
  const app = setup({ violationRows: [violationRow()], complaintTotals: [complaintTotals()],
    complaintCategories: [complaintCategory()] }, { gateway: { perSourceConcurrency: 1, queueLimit: 1 } });
  const first = await Promise.all([app.violations(), app.complaints()]);
  assert.ok(first.some(envelope => envelope.coverage.reason === "busy"), "the small queue overflowed");
  await new Promise(resolve => setTimeout(resolve, 20));
  const after = [await app.violations(), await app.complaints()];
  assert.deepEqual(after.map(envelope => envelope.status), ["ok", "ok"], "every slot was released");
});

test("a rejected register lookup is not remembered", async () => {
  const app = setup({ register: 503 });
  assert.equal((await app.violations()).status, "unavailable");
  assert.equal((await app.complaints()).status, "unavailable");
  assert.equal(app.requests.filter(url => url.pathname.includes("kj4p")).length, 2);
});

test("only the HPD aggregate blocks may be cached without confirmed terms", () => {
  const registry = createBlockRegistry({ gateway: createGateway({ fetch: async () => new Response("[]") }) });
  const config = readCityDataConfig({});
  const allowed = [...registry.values()].filter(block => block.scope !== "neighborhood" && config.cacheAllowed(block.source.id, block.cacheBasis))
    .map(block => block.id).sort();
  assert.deepEqual(allowed, ["hpd-complaints", "hpd-violations"]);
  assert.equal(config.cacheAllowed("nyc-open-data"), false);
  assert.equal(config.cacheAllowed("fema-nfhl", registry.get("hpd-violations").cacheBasis), false);
  assert.equal(readCityDataConfig({ RENTTRUTH_CITY_CACHE_DISABLED_SOURCES: "nyc-open-data" })
    .cacheAllowed("nyc-open-data", registry.get("hpd-violations").cacheBasis), false);
  for (const id of allowed) {
    const block = registry.get(id);
    assert.equal(block.freshMs, 24 * 3_600_000);
    assert.equal(block.staleMs, 7 * 24 * 3_600_000);
    assert.ok(block.source.aggregation);
  }
});

test("a failure of any query is unavailable, not empty", async () => {
  for (const key of ["register", "violationRows"]) {
    const envelope = await setup({ [key]: 503 }).violations();
    assert.deepEqual([envelope.status, envelope.data], ["unavailable", null], key);
  }
});

test("with the cache disabled nothing is written; with it enabled only codes and counts are", async () => {
  const answers = { violationRows: [violationRow()],
    complaintTotals: [complaintTotals()], complaintCategories: [complaintCategory()] };
  const off = setup(answers);
  await Promise.all([off.violations(), off.complaints()]);
  assert.equal(off.written.length, 0);
  assert.equal((await off.violations("cached")).coverage.reason, "not_loaded");

  const on = setup(answers, { cache: true });
  const envelopes = await Promise.all([on.violations(), on.complaints()]);
  const requested = on.requests.length;
  assert.equal((await on.violations("cached")).status, "ok");
  assert.equal(on.requests.length, requested);
  assert.equal(on.written.length, 2);
  assert.doesNotMatch(JSON.stringify([on.written, envelopes, on.logs]),
    /4B|Private Person|Jane|555-0100|example\.test|novdescription|apartment/);
});

test("labels exist for every category and status the code can produce", () => {
  for (const [category] of complaintCategoryRules) assert.ok(complaintCategoryLabels[category], category);
  assert.ok(complaintCategoryLabels.unrecognized);
  for (const status of ["awaiting", "certified", "not_accepted", "false_certification", "not_complied",
    "observed_corrected", "no_access", "partial_access", "postponed", "reopened", "lead_accepted",
    "informational", "unknown"]) assert.ok(openStatusLabels[status], status);
  for (const [order, [category, description]] of Object.entries(hpdOrders)) {
    assert.ok(category === -1 || hpdOrderCategories[category], order);
    assert.doesNotMatch(description ?? "", /do not use|retired|@|\d{3}-\d{4}/i, order);
  }
});
