// Stage 6 "Neighborhood & Amenities" blocks against synthetic answers of the open-data APIs. No external requests.
import assert from "node:assert/strict";
import test from "node:test";
import { createCache } from "../src/lib/server/city-data/cache.ts";
import { readCityDataConfig } from "../src/lib/server/city-data/config.ts";
import { haversineMeters, nearestPlaces, placeName } from "../src/lib/server/city-data/amenities-common.ts";
import { createGateway } from "../src/lib/server/city-data/gateway.ts";
import { createBlockRegistry } from "../src/lib/server/city-data/registry.ts";
import { createBlockService } from "../src/lib/server/city-data/service.ts";

const bin = "1000001";
const now = Date.parse("2026-12-16T12:00:00Z");
const point = { latitude: 40.7505, longitude: -73.9893 };
const blocks = ["transit-nearby", "parking-nearby", "schools-nearby", "childcare-nearby", "groceries-nearby", "healthcare-nearby", "parks-nearby"];
const personal = { entity_name: "JANE Q PRIVATE", owner: "Jane Private", phone: "212-555-0100", provider_name: "Private Person", phone_number: "555" };

// An offset of about `meters` north of the building.
const north = meters => ({ latitude: point.latitude + meters / 111_194.9, longitude: point.longitude });

function setup(answers = {}, { coordinates = point, status = {} } = {}) {
  const requests = [];
  const fetch = async url => {
    requests.push(url);
    const key = url.pathname.slice(10, 19);
    if (status[key]) return new Response("{}", { status: status[key] });
    let body = answers[key] ?? [];
    if (typeof body === "function") body = body(url);
    return Response.json(body, { headers: { "X-SODA2-Truth-Last-Modified": "Mon, 14 Dec 2026 00:00:00 GMT" } });
  };
  const service = createBlockService({
    blocks: createBlockRegistry({ gateway: createGateway({ fetch, now: () => now, maxAttempts: 1 }), now: () => now }),
    cache: createCache({ now: () => now }),
    cacheAllowed: () => false,
    loadContext: async () => ({ bin, baseBbl: "1000010001", mapPlutoBbl: "1000010001", coordinates, address: null }),
    now: () => now, failurePauseMs: 0,
  });
  const load = async block => (await service.getBlock({ bin, block, mode: "load" })).envelope;
  const asked = dataset => requests.filter(url => url.pathname.includes(dataset));
  return { requests, load, asked };
}

test("without verified coordinates nothing is asked and nothing is shown", async () => {
  for (const coordinates of [null, { latitude: 0, longitude: 0 }, { latitude: 51.5, longitude: -0.12 }, { latitude: Number.NaN, longitude: -73.9 }]) {
    const app = setup({}, { coordinates });
    for (const block of blocks) {
      const envelope = await app.load(block);
      assert.equal(envelope.status, "not_applicable", block);
      assert.equal(envelope.coverage.reason, "no_coordinates");
      assert.equal(envelope.data, null);
    }
    assert.equal(app.requests.length, 0);
  }
});

test("subway: stations are grouped by complex with their lines and entrances, distances are straight lines", async () => {
  const there = north(150);
  const app = setup({
    "39hk-dx4f": [
      { complex_id: "607", stop_name: "34 St-Herald Sq", daytime_routes: "B D F M", structure: "Subway", ada: "1", gtfs_latitude: String(there.latitude), gtfs_longitude: String(there.longitude), ...personal },
      { complex_id: "607", stop_name: "34 St-Herald Sq", daytime_routes: "N Q R W", structure: "Subway", ada: "0", gtfs_latitude: String(there.latitude), gtfs_longitude: String(there.longitude) },
      { complex_id: "318", stop_name: "34 St-Penn Station", daytime_routes: "1 2 3", structure: "Subway", ada: "0", gtfs_latitude: String(north(400).latitude), gtfs_longitude: String(point.longitude) },
      { complex_id: "999", stop_name: "Broken", daytime_routes: "A", gtfs_latitude: "0", gtfs_longitude: "0" },
    ],
    "i9wp-a4ja": [
      { complex_id: "607", entry_allowed: "YES", entrance_latitude: String(north(110).latitude), entrance_longitude: String(point.longitude) },
      { complex_id: "607", entry_allowed: "NO", entrance_latitude: String(north(60).latitude), entrance_longitude: String(point.longitude) },
    ],
    "2ucp-7wg5": [
      { stop_id: "400716", stop_name: "W 34 ST/BROADWAY", route_short_name: "M34-SBS", latitude: String(north(120).latitude), longitude: String(point.longitude) },
      { stop_id: "400716", stop_name: "W 34 ST/BROADWAY", route_short_name: "M34A-SBS", latitude: String(north(120).latitude), longitude: String(point.longitude) },
      { stop_id: "400716", stop_name: "W 34 ST/BROADWAY", route_short_name: "M34-SBS", latitude: String(north(120).latitude), longitude: String(point.longitude) },
      { stop_id: "401360", stop_name: "7 AV/W 34 ST", route_short_name: "M7", latitude: String(north(500).latitude), longitude: String(point.longitude) },
    ],
  });
  const envelope = await app.load("transit-nearby");
  const [subway, bus] = envelope.data.groups;
  assert.equal(envelope.status, "ok");
  assert.deepEqual(subway.places.map(place => [place.name, place.meters, place.tags]),
    [["34 St-Herald Sq", 150, ["B", "D", "F", "M", "N", "Q", "R", "W"]], ["34 St-Penn Station", 400, ["1", "2", "3"]]]);
  assert.match(subway.places[0].note, /2 entrances listed, the nearest one with entry about 110 m away \(straight line\)/);
  assert.match(subway.places[0].note, /accessible/);
  assert.deepEqual(bus.places.map(place => [place.name, place.meters, place.tags]),
    [["W 34 St/Broadway", 120, ["M34-SBS", "M34A-SBS"]], ["7 Av/W 34 St", 500, ["M7"]]]);
  assert.equal(envelope.data.excludedRecords, 1, "the record at 0,0 is dropped");
  assert.equal(app.requests.length, 3, "buses and stations, then the entrances of the shown stations");
  for (const url of app.requests) assert.equal(url.hostname, "data.ny.gov");
  assert.ok(!/walk|minute/i.test(JSON.stringify(envelope.data)), "no walking time or route");
  assert.ok(!/JANE|Private|555/.test(JSON.stringify(envelope)), "no personal field");
  assert.match(app.asked("2ucp-7wg5")[0].searchParams.get("$where"), /in_effect='true'/);
});

test("parking: meters are grouped by street segment, duplicates counted once, nothing about free spaces", async () => {
  const meter = (number, extra = {}) => ({ meter_number: number, facility: "On Street", on_street: "WEST 35 STREET", from_street: "BROADWAY", to_street: "7 AVENUE",
    side_of_street: "N", meter_hours: "3HR Com Mon-Fri 0800-1800", lat: String(north(80).latitude), long: String(point.longitude), ...extra });
  const app = setup({ "693u-uax6": [meter("1"), meter("2"), meter("2"), meter("3", { lat: "0", long: "0" }),
    meter("4", { parking_facility_name: "MUNICIPAL LOT 5", facility: "Municipal", lat: String(north(200).latitude) })] });
  const envelope = await app.load("parking-nearby");
  const [streets, lots] = envelope.data.groups;
  assert.deepEqual(streets.places.map(place => [place.name, place.meters, place.note]),
    [["West 35 Street, between Broadway and 7 Avenue (N side)", 80, "2 active meters within 400 m"]]);
  assert.deepEqual(lots.places.map(place => [place.name, place.meters]), [["Municipal Lot 5", 200]]);
  assert.equal(envelope.data.excludedRecords, 1);
  assert.match(app.requests[0].searchParams.get("$where"), /status='Active'/);
  assert.ok(!/available|free|vacan/i.test(JSON.stringify(envelope.data)));
});

test("schools: nearest schools with levels, the zone is only a published boundary, bad data is refused", async () => {
  const school = (name, meters, extra = {}) => ({ facname: name, address: "525 WEST 44 STREET", factype: "ELEMENTARY SCHOOL - PUBLIC", facsubgrp: "PUBLIC K-12 SCHOOLS",
    latitude: String(north(meters).latitude), longitude: String(point.longitude), ...extra });
  const app = setup({
    "ji82-xba5": [school("P.S. 051 ELIAS HOWE", 300), school("P.S. 051 ELIAS HOWE", 300), school("FAR SCHOOL", 5000), school("LOST", 10, { latitude: "0", longitude: "0" })],
    "cmjf-yawu": [{ label: "51", schooldist: "2.0", remarks: "free text must not pass", the_geom: "huge" }],
  });
  const envelope = await app.load("schools-nearby");
  assert.deepEqual(envelope.data.groups[0].places.map(place => [place.name, place.meters, place.tags]), [["P.S. 051 Elias Howe", 300, ["Public school", "Elementary"]]]);
  assert.deepEqual(envelope.data.zone, { label: "51", district: 2, schoolYear: "2024-2025" });
  assert.equal(envelope.data.excludedRecords, 1);
  assert.ok(!/free text|huge/.test(JSON.stringify(envelope)));
  assert.match(app.asked("cmjf-yawu")[0].searchParams.get("$where"), /^intersects\(the_geom,'POINT\(-73\.989300 40\.750500\)'\)$/);
  const none = await setup({ "cmjf-yawu": [] }).load("schools-nearby");
  assert.equal(none.data.zone, null);
  assert.equal(none.status, "empty");
  assert.equal((await setup({ "cmjf-yawu": [{ label: "1" }, { label: "2" }] }).load("schools-nearby")).status, "unavailable");
  assert.equal((await setup({ "cmjf-yawu": [{ label: "<script>" }] }).load("schools-nearby")).status, "unavailable");
});

test("child care: the same site listed as day care and pre-K is one place", async () => {
  const site = (subgroup, extra = {}) => ({ facname: "CHELSEA DAY SCHOOL", address: "100 WEST 20 STREET", facsubgrp: subgroup,
    latitude: String(north(500).latitude), longitude: String(point.longitude), ...extra });
  const app = setup({ "ji82-xba5": [site("DAY CARE"), site("DOE UNIVERSAL PRE-KINDERGARTEN"), site("PUBLIC K-12 SCHOOLS")] });
  const envelope = await app.load("childcare-nearby");
  assert.deepEqual(envelope.data.groups[0].places.map(place => [place.name, place.tags]), [["Chelsea Day School", ["Day care", "DOE universal pre-K"]]]);
  assert.equal(envelope.data.excludedRecords, 1, "a record of another kind is not shown");
  assert.match(app.requests[0].searchParams.get("$where"), /facsubgrp in\('DAY CARE'/);
});

test("food stores: trade names only, no size classification, no pharmacy list is claimed", async () => {
  const store = (name, meters, feet, extra = {}) => ({ license_number: String(meters), dba_name: name, street_number: "110", street_name: "W 32ND STREET", square_footage: feet,
    georeference: { type: "Point", coordinates: [point.longitude, north(meters).latitude] }, entity_name: "JANE Q PRIVATE", ...extra });
  const app = setup({ "9a8c-vfzj": [store("JACKS MARKET", 60, "1200"), store("NOAH GOURMET DELI", 80, "1200733"), store(undefined, 90, "10"), store("NO POINT", 100, "10", { georeference: undefined })] });
  const envelope = await app.load("groceries-nearby");
  assert.equal(envelope.data.groups.length, 1);
  assert.deepEqual(envelope.data.groups[0].places.map(place => [place.name, place.note]), [["Jacks Market", null], ["Noah Gourmet Deli", null]]);
  assert.ok(!/sq ft|square_footage/i.test(JSON.stringify(envelope)) && !/square_footage/.test(app.requests[0].searchParams.get("$select")));
  assert.equal(envelope.data.excludedRecords, 2);
  assert.ok(!/JANE|Private/i.test(JSON.stringify(envelope)), "the legal entity is never shown");
  assert.equal(app.requests.length, 1);
});

test("health care: hospitals and clinics only, nothing else of the register", async () => {
  const facility = (name, code, meters) => ({ facility_name: name, fac_desc_short: code, address1: "1 Main Street", latitude: String(north(meters).latitude), longitude: String(point.longitude), operator_name: "Private Person" });
  const app = setup({ "vn5v-hh5r": url => (url.searchParams.get("$where").includes("fac_desc_short='HOSP'")
    ? [facility("BELLEVUE HOSPITAL CENTER", "HOSP", 1600)]
    : [facility("WEST MIDTOWN MEDICAL GROUP", "DTC", 490), facility("14 Penn Dental Center", "DTC-EC", 230), facility("HOME CARE", "LHCSA", 100)]) });
  const envelope = await app.load("healthcare-nearby");
  const [hospitals, clinics] = envelope.data.groups;
  assert.deepEqual(hospitals.places.map(place => [place.name, place.meters, place.tags]), [["Bellevue Hospital Center", 1600, ["Hospital"]]]);
  assert.deepEqual(clinics.places.map(place => [place.name, place.tags[0]]), [["14 Penn Dental Center", "Treatment center extension clinic"], ["West Midtown Medical Group", "Diagnostic and treatment center"]]);
  assert.equal(envelope.data.excludedRecords, 1);
  assert.ok(!/Private/.test(JSON.stringify(envelope)));
  for (const url of app.requests) assert.equal(url.hostname, "health.data.ny.gov");
});

test("parks: parks, playgrounds, sports and libraries are kept apart, areas are measured to their edge", async () => {
  const app = setup({
    "enfh-gkve": [
      { signname: "Bryant Park", typecategory: "Neighborhood Park", d: "510.4" },
      { signname: "Herald Square", typecategory: "Triangle/Plaza", d: "133.5" },
      { signname: "Chelsea Park", typecategory: "Playground", d: "850" },
      { signname: "Inside Park", typecategory: "Community Park", d: "0" },
      { signname: "Broken", typecategory: "Community Park", d: "-3" },
    ],
    "qnem-b8re": [{ primary_sport: "BKB", n: "4", d: "850.15" }, { primary_sport: "ZZZ", n: "1", d: "900" }],
    "ji82-xba5": [{ facname: "KIPS BAY LIBRARY", address: "446 THIRD AVENUE", latitude: String(north(670).latitude), longitude: String(point.longitude) }],
  });
  const envelope = await app.load("parks-nearby");
  const [parks, playgrounds, sports, libraries] = envelope.data.groups;
  assert.deepEqual(parks.places.map(place => [place.name, place.meters]), [["Inside Park", 0], ["Bryant Park", 510]]);
  assert.match(parks.places[0].note, /inside or at the edge/);
  assert.deepEqual(playgrounds.places.map(place => place.name), ["Chelsea Park"]);
  assert.deepEqual(sports.places.map(place => [place.name, place.meters, place.note]), [["Basketball", 850, "4 active facilities within 1000 m"], ["Other sport", 900, "1 active facility within 1000 m"]]);
  assert.deepEqual(libraries.places.map(place => [place.name, place.meters]), [["Kips Bay Library", 670]]);
  assert.equal(envelope.data.excludedRecords, 1);
  assert.equal(app.requests.length, 3);
  // Polygons are found with "intersects" (a park whose edge is near, not only whose centre is near).
  for (const dataset of ["enfh-gkve", "qnem-b8re"]) {
    const where = app.asked(dataset)[0].searchParams.get("$where");
    assert.match(where, /^intersects\(multipolygon,'POLYGON\(\(/);
    assert.ok(!where.includes("within_circle"));
  }
});

test("a place listed twice is one place, and names are made readable without changing mixed-case names", () => {
  const same = { address: "1 MAIN ST", meters: 100, tags: [], note: null };
  const { places, total } = nearestPlaces([{ ...same, name: "Cafe" }, { ...same, name: "CAFE", meters: 120, tags: ["x"] }, { ...same, name: "Other", address: "2 Main St" }]);
  assert.equal(total, 2);
  assert.deepEqual(places.map(place => [place.name, place.tags]), [["Cafe", ["x"]], ["Other", []]]);
  assert.equal(placeName("P.S. 051 ELIAS HOWE"), "P.S. 051 Elias Howe");
  assert.equal(placeName("YMCA OF GREATER NEW YORK"), "YMCA of Greater New York");
  assert.equal(placeName("7-ELEVEN STORE 39308A"), "7-Eleven Store 39308A");
  assert.equal(placeName("Whole Foods Market"), "Whole Foods Market");
  assert.equal(placeName("<b>bad</b>"), null);
  assert.ok(Math.abs(haversineMeters(point, north(1000).latitude, point.longitude) - 1000) < 1);
});

test("the nearest places are kept when the answer is cut, an unordered cut makes the block partial", async () => {
  const stores = Array.from({ length: 61 }, (_, index) => ({ license_number: String(index), dba_name: `Store ${index}`, street_number: "1", street_name: "Main St",
    georeference: { type: "Point", coordinates: [point.longitude, north(10 + index).latitude] } }));
  const cut = await setup({ "9a8c-vfzj": stores }).load("groceries-nearby");
  assert.equal(cut.status, "ok");
  assert.equal(cut.data.groups[0].more, true);
  assert.equal(cut.data.groups[0].places.length, 10);
  const schools = Array.from({ length: 501 }, (_, index) => ({ facname: `School ${index}`, facsubgrp: "PUBLIC K-12 SCHOOLS", latitude: String(point.latitude), longitude: String(point.longitude) }));
  assert.equal((await setup({ "ji82-xba5": schools }).load("schools-nearby")).status, "partial");
});

test("no records is an empty answer that does not claim there is nothing", async () => {
  for (const block of blocks) {
    const envelope = await setup().load(block);
    assert.ok(["empty", "ok"].includes(envelope.status), block);
    for (const item of envelope.data.groups) assert.deepEqual(item.places, []);
  }
});

test("an unavailable source fails alone and is never read as an empty area", async () => {
  const app = setup({}, { status: { "9a8c-vfzj": 503 } });
  const failed = await app.load("groceries-nearby");
  assert.equal(failed.status, "unavailable");
  assert.equal(failed.coverage.reason, "source_error");
  assert.equal(failed.data, null);
  assert.notEqual((await app.load("transit-nearby")).status, "unavailable");
  assert.equal((await setup({}, { status: { "cmjf-yawu": 503 } }).load("schools-nearby")).status, "unavailable");
  assert.equal((await setup({}, { status: { "i9wp-a4ja": 500, "39hk-dx4f": [{ complex_id: "1", stop_name: "A", daytime_routes: "A", gtfs_latitude: "40.75", gtfs_longitude: "-73.99" }] } }).load("transit-nearby")).status, "unavailable");
});

test("nothing of the amenities is cached by default; with the operator's decision only reviewed datasets are, no snapshot is stored", () => {
  const registry = createBlockRegistry({ gateway: createGateway({}) });
  const byDefault = readCityDataConfig({});
  assert.deepEqual(blocks.filter(id => byDefault.cacheAllowed(registry.get(id).source.id, registry.get(id).cacheBasis)), [], "Open NY terms are not confirmed");
  const config = readCityDataConfig({ RENTTRUTH_CITY_CACHE_UNVERIFIED_SOURCES: "ny-open-data" });
  const cached = blocks.filter(id => config.cacheAllowed(registry.get(id).source.id, registry.get(id).cacheBasis));
  assert.deepEqual(cached, ["transit-nearby", "groceries-nearby"]);
  // The permission is per dataset and per portal: an unreviewed dataset or another portal does not inherit it.
  const basis = registry.get("groceries-nearby").cacheBasis;
  assert.match(basis, /9a8c-vfzj/);
  assert.equal(config.cacheAllowed("ny-open-data", basis), true);
  assert.equal(config.cacheAllowed("ny-open-data", basis.replace("9a8c-vfzj", "zzzz-zzzz")), false, "a dataset that was not reviewed");
  assert.equal(config.cacheAllowed("nyc-open-data", basis), false, "another portal");
  assert.equal(config.cacheAllowed("ny-health-data", basis), false, "another portal");
  for (const id of blocks) assert.equal(registry.get(id).scope, "neighborhood");
  assert.deepEqual(registry.get("healthcare-nearby").source.datasets.map(item => item.id), ["vn5v-hh5r"]);
});
