// Stage 7 blocks (building information, environmental factors, flood zone) and the map helpers against
// synthetic answers of the open-data APIs. No external requests.
import assert from "node:assert/strict";
import test from "node:test";
import { createCache } from "../src/lib/server/city-data/cache.ts";
import { readCityDataConfig } from "../src/lib/server/city-data/config.ts";
import { haversineMeters } from "../src/lib/server/city-data/amenities-common.ts";
import { createGateway } from "../src/lib/server/city-data/gateway.ts";
import { createBlockRegistry } from "../src/lib/server/city-data/registry.ts";
import { createBlockService } from "../src/lib/server/city-data/service.ts";
import { circleRing, mapPlaces } from "../src/lib/map-places.ts";
import { isAllowedMapUrl, readMapConfig } from "../src/lib/map-config.ts";

const bin = "3001011";
const lot = "3001860030";
const now = Date.parse("2026-12-16T12:00:00Z");
const point = { latitude: 40.6845, longitude: -73.9793 };
const north = meters => ({ latitude: point.latitude + meters / 111_194.9, longitude: point.longitude });
const buildingBlocks = ["building-characteristics", "building-registration", "building-energy", "building-permits"];
const placeBlocks = ["environment-nearby", "flood-zone"];

function setup(answers = {}, { coordinates = point, status = {} } = {}) {
  const requests = [];
  const fetch = async url => {
    requests.push(url);
    const key = url.hostname.includes("fema") ? "fema" : url.pathname.slice(10, 19);
    if (status[key]) return new Response("{}", { status: status[key] });
    let body = answers[key] ?? [];
    if (typeof body === "function") body = body(url);
    return Response.json(body, { headers: { "X-SODA2-Truth-Last-Modified": "Mon, 14 Dec 2026 00:00:00 GMT" } });
  };
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway: createGateway({ fetch, now: () => now, maxAttempts: 1 }), now: () => now }),
    cache: createCache({ now: () => now }),
    cacheAllowed: () => false,
    loadContext: async () => ({ bin, baseBbl: lot, mapPlutoBbl: lot, coordinates, address: null }),
    now: () => now, failurePauseMs: 0,
  });
  const load = async block => (await service.getBlock({ bin, block, mode: "load" })).envelope;
  return { requests, load, asked: dataset => requests.filter(url => url.pathname.includes(dataset)) };
}

const plutoRow = (extra = {}) => ({ bbl: `${lot}.00000000`, yearbuilt: "1910", yearalter1: "2004", yearalter2: "0", numfloors: "4.0000000", unitsres: "7", unitstotal: "8", numbldgs: "1", bldgclass: "C7", histdist: "PARK SLOPE HISTORIC DISTRICT", ownername: "JANE PRIVATE", ...extra });
const hpdRow = (extra = {}) => ({ bin, legalstories: "4", legalclassa: "7", legalclassb: "0", dobbuildingclass: "NEW LAW TENEMENT", managementprogram: "PVT", recordstatus: "Active", ...extra });

test("building characteristics: lot facts and building facts are kept apart, impossible values become unknown", async () => {
  const app = setup({ "64uk-42ks": [plutoRow({ yearbuilt: "0", numfloors: "0" })], "kj4p-ruqc": [hpdRow()] });
  const envelope = await app.load("building-characteristics");
  assert.equal(envelope.status, "ok");
  const { lot: facts, building } = envelope.data;
  assert.deepEqual([facts.bbl, facts.yearBuilt, facts.floors, facts.residentialUnits, facts.alteredYears, facts.historicDistrict], [lot, null, null, 7, [2004], "Park Slope Historic District"]);
  assert.deepEqual([building.stories, building.classAUnits, building.dobClass], [4, 7, "NEW LAW TENEMENT"]);
  assert.ok(!/JANE|PRIVATE|ownername/i.test(JSON.stringify(envelope)), "no owner");
  assert.match(app.asked("64uk-42ks")[0].searchParams.get("$where"), new RegExp(`bbl='${lot}'`));
  assert.ok(!app.asked("64uk-42ks")[0].searchParams.get("$select").includes("ownername"));
});

test("building characteristics: a row of another lot or building is not used, one failing source makes the block partial", async () => {
  const other = setup({ "64uk-42ks": [plutoRow({ bbl: "3001860031.00000000" })], "kj4p-ruqc": [hpdRow({ bin: "3999999" })] });
  const empty = await other.load("building-characteristics");
  assert.deepEqual([empty.data.lot, empty.data.building], [null, null]);
  const partial = await setup({ "kj4p-ruqc": [hpdRow()] }, { status: { "64uk-42ks": 503 } }).load("building-characteristics");
  assert.equal(partial.status, "partial");
  assert.deepEqual(partial.data.unavailable, ["Tax lot (PLUTO)"]);
  assert.equal(partial.data.building.stories, 4);
  const failed = await setup({}, { status: { "64uk-42ks": 503, "kj4p-ruqc": 503 } }).load("building-characteristics");
  assert.equal(failed.status, "unavailable");
});

test("building blocks need no coordinates; lot-based blocks need a lot", async () => {
  const app = setup({ "64uk-42ks": [plutoRow()], "kj4p-ruqc": [hpdRow()] }, { coordinates: null });
  for (const block of buildingBlocks) assert.notEqual((await app.load(block)).status, "not_applicable", block);
});

test("registration: only businesses are named as managing agent, owners are never read", async () => {
  const app = setup({
    "tesw-yqqr": [{ registrationid: "375642", bin, lastregistrationdate: "2026-09-10T00:00:00.000", registrationenddate: "2027-09-01T00:00:00.000" }],
    "kj4p-ruqc": [hpdRow()],
    "feu5-w2e2": [{ registrationid: "375642", type: "Agent", corporationname: "CROSSTOWN MGMT CORP" }, { registrationid: "999", type: "Agent", corporationname: "OTHER LLC" }],
  });
  const envelope = await app.load("building-registration");
  assert.deepEqual([envelope.data.registered, envelope.data.lastRegistered, envelope.data.validUntil, envelope.data.managementProgram], [true, "2026-09-10", "2027-09-01", "PVT"]);
  assert.deepEqual(envelope.data.agents, ["Crosstown MGMT Corp"]);
  const where = app.asked("feu5-w2e2")[0].searchParams;
  assert.match(where.get("$where"), /type='Agent'/);
  assert.match(where.get("$where"), /firstname IS NULL AND lastname IS NULL/);
  assert.ok(!/CorporateOwner|IndividualOwner/.test(where.get("$where")));
});

test("registration: a failing contact source keeps the registration and says what is missing", async () => {
  const app = setup({ "tesw-yqqr": [{ registrationid: "375642", bin, lastregistrationdate: "2026-09-10T00:00:00.000", registrationenddate: "2027-09-01T00:00:00.000" }], "kj4p-ruqc": [hpdRow()] }, { status: { "feu5-w2e2": 503 } });
  const envelope = await app.load("building-registration");
  assert.equal(envelope.status, "partial");
  assert.deepEqual(envelope.data.unavailable, ["HPD registration contacts"]);
  assert.equal(envelope.data.registered, true);
  const none = await setup({ "kj4p-ruqc": [] }).load("building-registration");
  assert.equal(none.data.registered, false);
});

test("energy: reports of the lot only, newest first, impossible values dropped", async () => {
  const row = (year, score, eui, extra = {}) => ({ report_year: String(year), property_id: "4398177", nyc_borough_block_and_lot: lot, primary_property_type: "Multifamily Housing", year_built: "1930", number_of_buildings: "1", energy_star_score: score, site_eui_kbtu_ft: eui, ...extra });
  const app = setup({ "5zyy-y8am": [row(2025, "79", "59.9"), row(2024, "250", "-3"), row(2023, "Not Available", "61.4"), row(2025, "10", "1", { nyc_borough_block_and_lot: "3001860031" })] });
  const envelope = await app.load("building-energy");
  assert.equal(envelope.data.properties.length, 1);
  assert.deepEqual(envelope.data.properties[0].reports, [
    { year: 2025, energyStarScore: 79, siteEui: 59.9 }, { year: 2024, energyStarScore: null, siteEui: null }, { year: 2023, energyStarScore: null, siteEui: 61.4 },
  ]);
  assert.equal((await setup({}).load("building-energy")).status, "empty");
});

test("permits: counts by type for the last three years, no descriptions or names", async () => {
  const app = setup({ "rbx6-tga4": [
    { work_type: "Plumbing", permit_status: "Permit Issued", n: "2", latest: "2026-07-23T00:00:00.000", job_description: "APARTMENT 3 FOR JANE", owner_name: "JANE" },
    { work_type: "Plumbing", permit_status: "Signed-off", n: "1", latest: "2025-01-02T00:00:00.000" },
    { work_type: "Sign", permit_status: "Signed-off", n: "4", latest: "2024-01-02T00:00:00.000" },
  ] });
  const envelope = await app.load("building-permits");
  assert.deepEqual([envelope.data.since, envelope.data.total, envelope.data.notSignedOff, envelope.data.latestIssued], ["2023-12-16", 7, 2, "2026-07-23"]);
  assert.deepEqual(envelope.data.byWorkType, [{ type: "Sign", count: 4 }, { type: "Plumbing", count: 3 }]);
  assert.ok(!/JANE|APARTMENT/.test(JSON.stringify(envelope)));
  assert.ok(!/job_description|owner/.test(app.asked("rbx6-tga4")[0].searchParams.get("$select")));
});

const environmentAnswers = () => {
  const lotPoint = north(120);
  return {
    "inkn-q76z": [{ street_name: "BROOKLYN QUEENS EXPRESSWAY", d: "233.4" }],
    "anc7-97cy": [{ feat_code: "2410", name: "BMT P CANARSIE", d: "110.2" }, { feat_code: "2430", name: "VIADUCT", d: "50" }, { feat_code: "2400", name: "NO NAME", d: "300.4" }],
    "ji82-xba5": [
      { facname: "ENGINE 226", address: "409 STATE STREET", factype: "FIREHOUSE", latitude: String(north(410).latitude), longitude: String(point.longitude) },
      { facname: "BROOKLYN HOSPITAL CENTER", factype: "HOSPITAL", latitude: String(north(300).latitude), longitude: String(point.longitude) },
      { facname: "GREEN-WOOD CEMETERY", factype: "CEMETERY", latitude: String(north(900).latitude), longitude: String(point.longitude) },
      { facname: "BAD ONE", factype: "FIREHOUSE", latitude: "abc", longitude: "-73.9" },
    ],
    "64uk-42ks": [{ address: "523 ATLANTIC AVENUE", latitude: String(lotPoint.latitude), longitude: String(point.longitude) }, { address: "NO POINT" }],
    "rbx6-tga4": url => (url.searchParams.get("$group")
      ? [{ work_type: "Plumbing", n: "10", buildings: "8" }, { work_type: "Sign", n: "2", buildings: "2" }]
      : [{ n: "68", buildings: "27" }]),
  };
};

test("environment: groups, kinds and distances, bad rows excluded, no claims of noise", async () => {
  const app = setup(environmentAnswers());
  const envelope = await app.load("environment-nearby");
  assert.equal(envelope.status, "ok");
  const groups = Object.fromEntries(envelope.data.groups.map(group => [group.id, group]));
  assert.deepEqual(groups.highways.places.map(place => [place.name, place.meters]), [["Brooklyn Queens Expressway", 230]]);
  assert.deepEqual(groups.rail.places.map(place => [place.name, place.tags[0]]), [["BMT P Canarsie", "Elevated railroad or elevated subway line"], ["Unnamed line", "Railroad at ground level"]], "a viaduct centerline is not a railway kind");
  assert.deepEqual(groups.fire_stations.places.map(place => [place.name, place.meters]), [["Engine 226", 410]]);
  assert.deepEqual(groups.hospitals.places.map(place => place.name), ["Brooklyn Hospital Center"]);
  assert.deepEqual(groups.cemeteries.places, [], "900 m is outside the 500 m radius");
  assert.deepEqual(groups.industrial.places.map(place => [place.name, place.meters]), [["523 Atlantic Avenue", 120]]);
  assert.deepEqual(envelope.data.construction, { radiusMeters: 200, permits: 68, buildings: 27, byWorkType: [{ type: "Plumbing", permits: 10 }, { type: "Sign", permits: 2 }] });
  assert.equal(envelope.data.excludedRecords, 3, "a viaduct line, a bad coordinate and a lot without a point");
  assert.ok(!/\bnoise|loud|danger|score\b/i.test(JSON.stringify(envelope.data)));
  for (const url of app.requests) assert.equal(url.hostname, "data.cityofnewyork.us");
  assert.ok(!app.asked("rbx6-tga4")[0].searchParams.get("$select").includes("description"));
});

test("environment: a failing construction total does not fail the block; a failing main source does", async () => {
  const answers = environmentAnswers();
  const seen = [];
  answers["rbx6-tga4"] = url => { seen.push(url); if (!url.searchParams.get("$group")) throw new Error("boom"); return [{ work_type: "Plumbing", n: "1", buildings: "1" }]; };
  const partial = await setup(answers).load("environment-nearby");
  assert.notEqual(partial.status, "unavailable");
  assert.equal(partial.data.construction, null);
  const failed = await setup(environmentAnswers(), { status: { "inkn-q76z": 503 } }).load("environment-nearby");
  assert.equal(failed.status, "unavailable");
});

test("flood zone: the special flood hazard area wins, no polygon is an empty answer, an error is not an answer", async () => {
  const feature = (zone, sfha, subtype = "") => ({ attributes: { FLD_ZONE: zone, ZONE_SUBTY: subtype, SFHA_TF: sfha } });
  const hazard = await setup({ fema: { features: [feature("X", "F", "AREA OF MINIMAL FLOOD HAZARD"), feature("AE", "T", "")] } }).load("flood-zone");
  assert.deepEqual(hazard.data, { zone: "AE", subtype: null, specialFloodHazardArea: true });
  const none = await setup({ fema: { features: [] } }).load("flood-zone");
  assert.equal(none.status, "empty");
  assert.equal(none.data.zone, null);
  assert.equal((await setup({ fema: { error: { code: 500 } } }).load("flood-zone")).status, "unavailable");
  const app = setup({ fema: { features: [] } });
  await app.load("flood-zone");
  assert.equal(app.requests[0].hostname, "hazards.fema.gov");
});

test("without coordinates the environment and flood blocks ask nothing", async () => {
  for (const coordinates of [null, { latitude: 0, longitude: 0 }, { latitude: Number.NaN, longitude: -73.9 }]) {
    const app = setup({}, { coordinates });
    for (const block of placeBlocks) {
      const envelope = await app.load(block);
      assert.equal(envelope.status, "not_applicable", block);
      assert.equal(envelope.coverage.reason, "no_coordinates");
    }
    assert.equal(app.requests.length, 0);
  }
});

test("none of the stage 7 blocks is cached by default, and a permission does not travel between sources", () => {
  const registry = createBlockRegistry({ gateway: createGateway({ fetch: async () => new Response("[]") }) });
  const config = readCityDataConfig({});
  for (const block of [...buildingBlocks, ...placeBlocks]) {
    const definition = registry.get(block);
    assert.equal(config.cacheAllowed(definition.source.id, definition.cacheBasis), false, block);
    assert.equal(definition.cacheBasis, undefined);
  }
  assert.equal(registry.get("flood-zone").source.id, "fema-nfhl");
});

test("map: places come from loaded blocks only, places without a position are skipped, the ring is a 500 m circle", () => {
  const envelope = groups => ({ data: { groups, excludedRecords: 0 } });
  const loaded = {
    "transit-nearby": envelope([{ id: "subway", radiusMeters: 1600, more: false, places: [
      { name: "34 St", address: null, meters: 200, tags: [], note: null, latitude: 40.7, longitude: -73.99 }, { name: "No position", address: null, meters: 300, tags: [], note: null }] }]),
    "parks-nearby": envelope([{ id: "parks", radiusMeters: 1200, more: false, places: [{ name: "Bryant Park", address: null, meters: 0, tags: [], note: null, latitude: 40.75, longitude: -73.98 }] }]),
    "unknown-block": envelope([{ id: "x", radiusMeters: 1, more: false, places: [{ name: "Ignored", address: null, meters: 1, tags: [], note: null, latitude: 40.7, longitude: -73.9 }] }]),
  };
  const places = mapPlaces(loaded);
  assert.deepEqual(places.map(place => [place.category, place.name, place.approximate]), [["transit", "34 St", false], ["parks", "Bryant Park", true]]);
  assert.deepEqual(mapPlaces({}), []);
  const ring = circleRing(point, 500);
  assert.deepEqual(ring[0], ring[ring.length - 1]);
  for (const [longitude, latitude] of ring) {
    const meters = haversineMeters(point, latitude, longitude);
    assert.ok(Math.abs(meters - 500) / 500 < 0.006, `${meters}`);
  }
});

test("map configuration: off by default, a style needs https, an attribution and the operator's confirmation", () => {
  assert.deepEqual(readMapConfig({}), { mode: "off" });
  assert.deepEqual(readMapConfig({ RENTTRUTH_MAP: "local" }), { mode: "local" });
  const style = { RENTTRUTH_MAP: "style", RENTTRUTH_MAP_STYLE_URL: "https://tiles.example.org/style.json", RENTTRUTH_MAP_ATTRIBUTION: "© Example contributors", RENTTRUTH_MAP_TERMS_CONFIRMED: "yes" };
  assert.deepEqual(readMapConfig(style), { mode: "style", styleUrl: "https://tiles.example.org/style.json", attribution: "© Example contributors", allowedOrigins: ["https://tiles.example.org"] });
  for (const broken of [{ RENTTRUTH_MAP_TERMS_CONFIRMED: undefined }, { RENTTRUTH_MAP_ATTRIBUTION: "" }, { RENTTRUTH_MAP_STYLE_URL: "http://tiles.example.org/style.json" }, { RENTTRUTH_MAP_STYLE_URL: "not a url" }]) {
    assert.deepEqual(readMapConfig({ ...style, ...broken }), { mode: "off" });
  }
});

test("the stage 6 places carry positions for the map", async () => {
  const app = setup({ "9a8c-vfzj": [{ license_number: "1", dba_name: "JACKS MARKET", street_number: "1", street_name: "MAIN ST", georeference: { type: "Point", coordinates: [point.longitude, north(60).latitude] } }] });
  const envelope = await app.load("groceries-nearby");
  const [place] = envelope.data.groups[0].places;
  assert.equal(typeof place.latitude, "number");
  assert.ok(Math.abs(haversineMeters(point, place.latitude, place.longitude) - 60) < 3);
});

test("HPD records of one BIN: the single active record is used, a demolished one is not, several active ones are not guessed", async () => {
  const demolished = hpdRow({ recordstatus: "Inactive", legalstories: "3", managementprogram: "OLD" });
  const one = await setup({ "kj4p-ruqc": [demolished, hpdRow()], "64uk-42ks": [plutoRow()] }).load("building-characteristics");
  assert.equal(one.status, "ok");
  assert.equal(one.data.building.stories, 4);
  const two = await setup({ "kj4p-ruqc": [hpdRow(), hpdRow({ legalstories: "9" })], "64uk-42ks": [plutoRow()] }).load("building-characteristics");
  assert.equal(two.data.building, null);
  assert.deepEqual(two.data.unavailable, ["HPD building (no single active record)"]);
  assert.equal(two.status, "partial");
  const registration = await setup({ "tesw-yqqr": [{ registrationid: "1", bin, lastregistrationdate: "2026-09-10T00:00:00.000", registrationenddate: "2027-09-01T00:00:00.000" }], "kj4p-ruqc": [demolished] }).load("building-registration");
  assert.equal(registration.data.managementProgram, null);
});

test("a published program name such as M-L (NRF CITY) is kept, odd text is not", async () => {
  const keep = await setup({ "tesw-yqqr": [{ registrationid: "1", bin, lastregistrationdate: "2026-09-10T00:00:00.000", registrationenddate: "2027-09-01T00:00:00.000" }], "kj4p-ruqc": [hpdRow({ managementprogram: "M-L (NRF CITY)" })] }).load("building-registration");
  assert.equal(keep.data.managementProgram, "M-L (NRF CITY)");
  const odd = await setup({ "tesw-yqqr": [{ registrationid: "1", bin, lastregistrationdate: "2026-09-10T00:00:00.000", registrationenddate: "2027-09-01T00:00:00.000" }], "kj4p-ruqc": [hpdRow({ managementprogram: "<script>" })] }).load("building-registration");
  assert.equal(odd.data.managementProgram, null);
});

test("map requests: only allowed https origins, no credentials in the address, one bad entry turns the map off", () => {
  const style = { RENTTRUTH_MAP: "style", RENTTRUTH_MAP_STYLE_URL: "https://tiles.example.org/style.json", RENTTRUTH_MAP_ATTRIBUTION: "© Example", RENTTRUTH_MAP_TERMS_CONFIRMED: "yes" };
  const wide = readMapConfig({ ...style, RENTTRUTH_MAP_ALLOWED_ORIGINS: "https://tiles.example.org, https://fonts.example.org" });
  assert.deepEqual(wide.allowedOrigins, ["https://tiles.example.org", "https://fonts.example.org"]);
  for (const [url, ok] of [
    ["https://tiles.example.org/14/4824/6155.pbf", true], ["https://fonts.example.org/Noto/0-255.pbf", true], ["https://evil.example.com/x.png", false],
    ["http://tiles.example.org/x.png", false], ["https://tiles.example.org.evil.com/x", false], ["https://user:pw@tiles.example.org/x", false],
    ["//tiles.example.org/x", false], ["/relative/style.json", false], ["about:blank", false], ["data:image/png;base64,AAAA", true], ["blob:https://site.test/1", true],
  ]) assert.equal(isAllowedMapUrl(url, wide.allowedOrigins), ok, url);
  assert.equal(isAllowedMapUrl("https://tiles.example.org/a", []), false, "the local test map contacts nothing");
  for (const extra of ["https://tiles.example.org, ftp://x.org", "https://fonts.example.org", "not a url", "https://u:p@tiles.example.org"]) {
    assert.deepEqual(readMapConfig({ ...style, RENTTRUTH_MAP_ALLOWED_ORIGINS: extra }), { mode: "off" }, extra);
  }
  assert.deepEqual(readMapConfig({ ...style, RENTTRUTH_MAP_STYLE_URL: "https://u:p@tiles.example.org/style.json" }), { mode: "off" });
});

test("registration: records of owners, officers or people are ignored even if the source returns them", async () => {
  const app = setup({
    "tesw-yqqr": [{ registrationid: "375642", bin, lastregistrationdate: "2026-09-10T00:00:00.000", registrationenddate: "2027-09-01T00:00:00.000" }],
    "kj4p-ruqc": [hpdRow()],
    "feu5-w2e2": [
      { registrationid: "375642", type: "CorporateOwner", corporationname: "OWNER LLC" },
      { registrationid: "375642", type: "IndividualOwner", firstname: "JANE", lastname: "PRIVATE" },
      { registrationid: "375642", type: "Agent", corporationname: "SMITH REALTY", firstname: "JOHN", lastname: "SMITH" },
      { registrationid: "375642", type: "Agent", corporationname: "CROSSTOWN MGMT CORP" },
    ],
  });
  const envelope = await app.load("building-registration");
  assert.deepEqual(envelope.data.agents, ["Crosstown MGMT Corp"]);
  assert.ok(!/OWNER|JANE|PRIVATE|SMITH|Smith/.test(JSON.stringify(envelope)));
});

test("a lot with several buildings is reported as such, and lot figures stay in the lot part", async () => {
  const envelope = await setup({ "64uk-42ks": [plutoRow({ numbldgs: "3", yearbuilt: "1925" })], "kj4p-ruqc": [hpdRow()] }).load("building-characteristics");
  assert.equal(envelope.data.lot.buildingsOnLot, 3);
  assert.equal(envelope.data.lot.yearBuilt, 1925);
  assert.ok(!("yearBuilt" in envelope.data.building), "no lot figure in the building part");
});
