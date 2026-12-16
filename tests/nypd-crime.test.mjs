// Stage 5 block "nypd-neighborhood-crime" against synthetic Socrata answers. No external requests.
import assert from "node:assert/strict";
import test from "node:test";
import { createCache } from "../src/lib/server/city-data/cache.ts";
import { readCityDataConfig } from "../src/lib/server/city-data/config.ts";
import { createGateway } from "../src/lib/server/city-data/gateway.ts";
import { contiguousEnd, crimeParts, crimePeriod, lastClosedPeriodEnd, rangeOf } from "../src/lib/server/city-data/nypd-crime.ts";
import { createBlockRegistry } from "../src/lib/server/city-data/registry.ts";
import { createBlockService } from "../src/lib/server/city-data/service.ts";

const bin = "1000001";
const now = Date.parse("2026-12-10T12:00:00Z");
const point = { latitude: 40.7505, longitude: -73.9893 };
const block = "nypd-neighborhood-crime";

function setup({ historic = [], current = [], coverage = {}, status = {}, coordinates = point } = {}) {
  const requests = [];
  const cover = { historicLast: "2025-12-31", currentFirst: "2026-01-01", currentLast: "2026-09-30", ...coverage };
  const fetch = async url => {
    requests.push(url);
    const dataset = url.pathname.slice(10, 19);
    if (status[dataset]) return new Response("{}", { status: status[dataset] });
    const select = url.searchParams.get("$select");
    let body;
    if (select.startsWith("max(rpt_dt)")) body = [{ last: `${cover.historicLast}T00:00:00.000` }];
    else if (select.startsWith("min(rpt_dt)")) body = cover.currentFirst ? [{ first: `${cover.currentFirst}T00:00:00.000`, last: `${cover.currentLast}T00:00:00.000` }] : [{}];
    else body = dataset === "qgea-i56i" ? historic : current;
    return Response.json(body, { headers: { "X-SODA2-Truth-Last-Modified": "Wed, 09 Dec 2026 00:00:00 GMT" } });
  };
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway: createGateway({ fetch, now: () => now, maxAttempts: 1 }), now: () => now }),
    cache: createCache({ now: () => now }),
    cacheAllowed: () => false,
    loadContext: async () => ({ bin, baseBbl: "1000010001", mapPlutoBbl: "1000010001", coordinates, address: null }),
    now: () => now, failurePauseMs: 0,
  });
  const load = async () => (await service.getBlock({ bin, block, mode: "load" })).envelope;
  const counts = dataset => requests.filter(url => url.pathname.includes(dataset) && url.searchParams.get("$select").includes("count("));
  return { requests, load, counts };
}

const row = (ky, n) => ({ ky_cd: ky, n: String(n) });
const lows = envelope => Object.fromEntries(envelope.data.categories.map(item => [item.category, item.range.from]));

test("without verified coordinates nothing is asked and nothing is shown", async () => {
  for (const coordinates of [null, { latitude: 0, longitude: 0 }, { latitude: 51.5, longitude: -0.12 }, { latitude: Number.NaN, longitude: -73.9 }]) {
    const app = setup({ coordinates });
    const envelope = await app.load();
    assert.equal(envelope.status, "not_applicable");
    assert.equal(envelope.coverage.reason, "no_coordinates");
    assert.equal(envelope.data, null);
    assert.equal(app.requests.length, 0);
  }
});

test("categories are summed from the official key codes before they are put into ranges", async () => {
  const app = setup({
    historic: [row("105", 7), row("106", 10), row("344", 20), row("107", 8), row("109", 30), row("341", 40), row("110", 5)],
    current: [row("105", 1), row("106", 2), row("344", 3), row("341", 4), row("110", 5)],
  });
  const envelope = await app.load();
  assert.equal(envelope.status, "ok");
  // assault 35, robbery 8, burglary 8, larceny 74, motor vehicle theft 10
  assert.deepEqual(lows(envelope), { assault: 30, robbery: 0, burglary: 0, larceny: 70, motor_vehicle_theft: 10 });
  assert.deepEqual(envelope.data.categories.map(item => item.category), ["assault", "robbery", "burglary", "larceny", "motor_vehicle_theft"]);
});

test("counts are published as ranges of ten and no exact number, total or detail is published", async () => {
  assert.deepEqual([0, 1, 4, 9, 10, 19, 20, 2993].map(rangeOf).map(item => `${item.from}-${item.to}`),
    ["0-9", "0-9", "0-9", "0-9", "10-19", "10-19", "20-29", "2990-2999"]);
  const app = setup({ historic: [row("105", 4), row("107", 17), row("110", 3)], current: [row("109", 1234), row("107", 2)] });
  const envelope = await app.load();
  assert.deepEqual(envelope.data.categories, [
    { category: "assault", range: { from: 0, to: 9 } },
    { category: "robbery", range: { from: 0, to: 9 } },
    { category: "burglary", range: { from: 10, to: 19 } },
    { category: "larceny", range: { from: 1230, to: 1239 } },
    { category: "motor_vehicle_theft", range: { from: 0, to: 9 } },
  ]);
  // Parts of one category are summed before the range is chosen: 6 + 6 is 10-19, never two small values.
  const split = await setup({ historic: [row("105", 6)], current: [row("105", 6)] }).load();
  assert.equal(lows(split).robbery, 10);
  assert.deepEqual(Object.keys(envelope.data).sort(), ["categories", "period", "radiusMeters"]);
  const text = JSON.stringify(envelope);
  for (const exact of ["1234", "17", "suppressed", "count\""]) assert.ok(!text.includes(exact === "17" ? ":17" : exact), `no exact value: ${exact}`);
  assert.ok(!/total|sum/i.test(JSON.stringify(envelope.data)), "no total");
  assert.ok(!/latitude|longitude|40\.75|73\.98|cmplnt|lat_lon/i.test(text), "no coordinates, no case fields");
  // The record count says nothing: zero and a small number look the same.
  assert.equal(envelope.coverage.recordCount, 5);
  const none = await setup().load();
  assert.equal(none.status, "ok");
  assert.deepEqual(none.data.categories.map(item => item.range), Array(5).fill({ from: 0, to: 9 }));
});

test("radius and period are fixed and the datasets split the period by date", async () => {
  const app = setup({ historic: [row("105", 9)], current: [row("105", 9)] });
  const envelope = await app.load();
  assert.deepEqual(envelope.data.period, { from: "2025-10-01", to: "2026-09-30", months: 12 });
  assert.equal(envelope.data.radiusMeters, 500);
  assert.deepEqual([envelope.coverage.from, envelope.coverage.to], ["2025-10-01", "2026-09-30"]);
  const [historic] = app.counts("qgea-i56i");
  const [current] = app.counts("5uac-w243");
  assert.equal(app.counts("qgea-i56i").length + app.counts("5uac-w243").length, 2);
  for (const url of [historic, current]) {
    const where = url.searchParams.get("$where");
    assert.match(where, /within_circle\(lat_lon,40\.750500,-73\.989300,500\)/);
    assert.match(where, /ky_cd in\('106','344','105','107','109','341','110'\)/);
    assert.equal(url.searchParams.get("$select"), "ky_cd,count(distinct cmplnt_num) AS n");
    assert.equal(url.searchParams.get("$group"), "ky_cd");
  }
  assert.match(historic.searchParams.get("$where"), /rpt_dt>='2025-10-01' AND rpt_dt<'2026-01-01'/);
  assert.match(current.searchParams.get("$where"), /rpt_dt>='2026-01-01' AND rpt_dt<'2026-10-01'/);
  // The second load reuses the dataset coverage: only the two counts are asked.
  const before = app.requests.length;
  await app.load();
  assert.equal(app.requests.length - before, 2);
});

test("the period holds whole months that the data cover, and gaps shorten it", () => {
  assert.deepEqual(crimePeriod("2026-09-30"), { from: "2025-10-01", to: "2026-09-30", months: 12 });
  assert.deepEqual(crimePeriod("2026-09-14"), { from: "2025-09-01", to: "2026-08-31", months: 12 });
  assert.deepEqual(crimePeriod("2024-02-29"), { from: "2023-03-01", to: "2024-02-29", months: 12 });
  assert.deepEqual(crimePeriod("2026-01-31"), { from: "2025-02-01", to: "2026-01-31", months: 12 });
  const joined = { historicEnd: "2025-12-31", current: { start: "2026-01-01", end: "2026-09-30" } };
  assert.equal(contiguousEnd(joined), "2026-09-30");
  assert.equal(contiguousEnd({ ...joined, current: { start: "2026-04-01", end: "2026-09-30" } }), "2025-12-31", "a gap ends the period at Historic's end");
  assert.equal(contiguousEnd({ ...joined, current: null }), "2025-12-31");
  assert.equal(contiguousEnd({ historicEnd: "2026-12-31", current: { start: "2026-01-01", end: "2026-09-30" } }), "2026-12-31", "Historic caught up");
  // Overlapping datasets are split at Current's first day: no day is read from both.
  const overlap = { historicEnd: "2026-12-31", current: { start: "2026-01-01", end: "2026-09-30" } };
  assert.deepEqual(crimeParts(crimePeriod("2026-12-31"), overlap), { historic: { from: "2026-01-01", before: "2027-01-01" }, current: null });
  assert.deepEqual(crimeParts(crimePeriod("2026-09-30"), joined),
    { historic: { from: "2025-10-01", before: "2026-01-01" }, current: { from: "2026-01-01", before: "2026-10-01" } });
  assert.equal(crimeParts({ from: "2026-01-01", to: "2026-01-31", months: 12 }, joined).historic, null);
  assert.equal(crimeParts({ from: "2025-01-01", to: "2025-12-31", months: 12 }, joined).current, null);
  assert.equal(crimeParts({ from: "2025-01-01", to: "2025-12-31", months: 12 }, { ...joined, current: null }).current, null);
  // Only a closed year (Historic) or a closed quarter (Current) is published.
  assert.equal(lastClosedPeriodEnd("2026-03-10", false), "2025-12-31");
  assert.equal(lastClosedPeriodEnd("2026-09-14", true), "2026-06-30");
  assert.equal(lastClosedPeriodEnd("2026-09-30", true), "2026-09-30");
  assert.equal(lastClosedPeriodEnd("2026-01-05", true), "2025-12-31");
});

test("records of a recent month do not prove that the month is published", async () => {
  // Current has rows up to mid-September: only the closed quarter (to 30 June) is used.
  const partial = setup({ current: [row("105", 9)], coverage: { currentLast: "2026-09-14" } });
  assert.deepEqual((await partial.load()).data.period, { from: "2025-07-01", to: "2026-06-30", months: 12 });
  // Historic with rows of the new year only: a year that is not closed is not published either.
  const early = setup({ coverage: { historicLast: "2026-03-10", currentFirst: null } });
  assert.deepEqual((await early.load()).data.period, { from: "2025-01-01", to: "2025-12-31", months: 12 });
  assert.equal(early.counts("5uac-w243").length, 0);
  // Current just reset for a new year (no rows): Historic alone, no request to Current.
  const reset = setup({ historic: [row("105", 9)], coverage: { currentFirst: null } });
  assert.equal((await reset.load()).status, "ok");
  assert.equal(reset.counts("5uac-w243").length, 0);
});

test("a gap between the datasets is never counted as covered", async () => {
  const gap = setup({ historic: [row("105", 9)], coverage: { currentFirst: "2026-04-01" } });
  const envelope = await gap.load();
  assert.deepEqual(envelope.data.period, { from: "2025-01-01", to: "2025-12-31", months: 12 });
  assert.equal(gap.counts("5uac-w243").length, 0, "Current is not asked for days it does not follow");
});

test("when Historic is updated while Current still holds the year, no day is read twice", async () => {
  const app = setup({ historic: [row("105", 9)], current: [row("105", 9)], coverage: { historicLast: "2026-12-31" } });
  const envelope = await app.load();
  assert.deepEqual(envelope.data.period, { from: "2026-01-01", to: "2026-12-31", months: 12 });
  const [h] = app.counts("qgea-i56i"), [c] = app.counts("5uac-w243");
  assert.match(h.searchParams.get("$where"), /rpt_dt>='2026-01-01' AND rpt_dt<'2027-01-01'/);
  assert.equal(c, undefined, "Current is not read for days that Historic already covers");
});

test("an unknown offense code or a malformed answer is refused, not guessed", async () => {
  assert.equal((await setup({ historic: [row("999", 9)] }).load()).status, "unavailable");
  assert.equal((await setup({ historic: [{ ky_cd: "105", n: "many" }] }).load()).status, "unavailable");
  assert.equal((await setup({ coverage: { currentFirst: "2027-01-01", currentLast: "2026-01-01" } }).load()).status, "unavailable");
});

test("an unavailable source is reported as unavailable, never as zero complaints, and does not stick", async () => {
  for (const dataset of ["qgea-i56i", "5uac-w243"]) {
    const envelope = await setup({ status: { [dataset]: 503 } }).load();
    assert.equal(envelope.status, "unavailable");
    assert.equal(envelope.coverage.reason, "source_error");
    assert.equal(envelope.data, null);
  }
  const app = setup({ status: { "5uac-w243": 503 } });
  await app.load();
  const before = app.requests.length;
  await app.load();
  assert.ok(app.requests.length > before, "a failure is not remembered as an answer");
});

test("the block is not cached unless the operator decides so", () => {
  const config = readCityDataConfig({});
  assert.equal(config.cacheAllowed("nyc-open-data", undefined), false);
  const definition = createBlockRegistry({ gateway: createGateway({}) }).get(block);
  assert.equal(definition.cacheBasis, undefined);
  assert.equal(definition.scope, "neighborhood");
  assert.deepEqual(definition.source.datasets.map(item => item.id), ["qgea-i56i", "5uac-w243"]);
});
