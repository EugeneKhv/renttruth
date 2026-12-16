// Compares the "Neighborhood & Amenities" blocks with an independent computation on the RAW rows of
// the same real datasets: the whole datasets are downloaded here (nothing is stored), the nearest
// places are found with haversine distances and, for parks, the distance to the polygon edge is computed
// from the published geometry. Points are taken in all five boroughs. Real requests, no token.
// Usage: [PER_BOROUGH=3] node verify-amenities.mjs
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const { createGateway } = await import(new URL("gateway.ts", root).href);
const { createBlockRegistry } = await import(new URL("registry.ts", root).href);
const registry = createBlockRegistry({ gateway: createGateway({ requestsPerMinute: 100_000 }) });
const perBorough = Number(process.env.PER_BOROUGH ?? 3);

async function soda(host, dataset, params) {
  const url = new URL(`https://${host}/resource/${dataset}.json`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (response.ok) return response.json();
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`${dataset} failed`);
}
async function all(host, dataset, where, select) {
  const rows = [];
  for (let offset = 0; ; offset += 20_000) {
    const page = await soda(host, dataset, { $select: select, $where: where, $order: ":id", $limit: "20000", $offset: String(offset) });
    rows.push(...page);
    if (page.length < 20_000) return rows;
  }
}
const meters = (a, lat, lon) => {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return Infinity; // a bad record is never "near"
  const rad = Math.PI / 180, dLat = (lat - a.latitude) * rad, dLon = (lon - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(lat * rad) * Math.sin(dLon / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(h));
};
const norm = value => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

console.log("Downloading the datasets for the independent count ...");
const data = {
  stations: await all("data.ny.gov", "39hk-dx4f", "complex_id IS NOT NULL", "complex_id,stop_name,daytime_routes,gtfs_latitude,gtfs_longitude"),
  entrances: await all("data.ny.gov", "i9wp-a4ja", "complex_id IS NOT NULL", "complex_id,entry_allowed,entrance_latitude,entrance_longitude"),
  bus: await all("data.ny.gov", "2ucp-7wg5", "in_effect='true'", "stop_id,stop_name,route_short_name,latitude,longitude"),
  meters: await all("data.cityofnewyork.us", "693u-uax6", "status='Active'", "meter_number,parking_facility_name,on_street,from_street,to_street,side_of_street,lat,long"),
  food: await all("data.ny.gov", "9a8c-vfzj", `operation_type='Store' AND within_box(georeference,40.4,-74.4,41.0,-73.5)`, "license_number,dba_name,street_number,street_name,square_footage,georeference"),
  health: await all("health.data.ny.gov", "vn5v-hh5r", "fac_desc_short in('HOSP','DTC','DTC-EC','HOSP-EC')", "facility_name,fac_desc_short,address1,latitude,longitude"),
  facilities: await all("data.cityofnewyork.us", "ji82-xba5", "facsubgrp in('PUBLIC K-12 SCHOOLS','CHARTER K-12 SCHOOLS','NON-PUBLIC K-12 SCHOOLS','DAY CARE','DOE UNIVERSAL PRE-KINDERGARTEN','PRESCHOOLS FOR STUDENTS WITH DISABILITIES','PUBLIC LIBRARIES')",
    "facname,address,facsubgrp,latitude,longitude"),
};
console.log(Object.entries(data).map(([name, rows]) => `${name}=${rows.length}`).join(" "));

// Distance from a point to a GeoJSON multipolygon (equirectangular metres around the point).
function polygonDistance(point, multipolygon) {
  const kx = 111_194.9 * Math.cos(point.latitude * Math.PI / 180), ky = 111_194.9;
  const xy = ([lon, lat]) => [(lon - point.longitude) * kx, (lat - point.latitude) * ky];
  let best = Infinity;
  for (const polygon of multipolygon.coordinates) {
    let inside = false;
    polygon.forEach((ring, index) => {
      const points = ring.map(xy);
      let hit = false;
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const [x1, y1] = points[i], [x2, y2] = points[j];
        if ((y1 > 0) !== (y2 > 0) && 0 < ((x2 - x1) * (0 - y1)) / (y2 - y1) + x1) hit = !hit;
        const dx = x2 - x1, dy = y2 - y1, t = Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(x1 + t * dx, y1 + t * dy));
      }
      if (index === 0) inside = hit; else if (hit) inside = false;
    });
    if (inside) return 0;
  }
  return best;
}

// A polygon around the circle: Socrata's within_circle tests only a representative point of a park.
function circlePolygon(point, radius, sides = 32) {
  const outer = radius / Math.cos(Math.PI / sides), kx = 111_194.9 * Math.cos(point.latitude * Math.PI / 180);
  return `POLYGON((${Array.from({ length: sides + 1 }, (_, i) => { const a = 2 * Math.PI * (i % sides) / sides;
    return `${(point.longitude + outer * Math.sin(a) / kx).toFixed(6)} ${(point.latitude + outer * Math.cos(a) / 111_194.9).toFixed(6)}`; }).join(",")}))`;
}
const boroughs = [1, 2, 3, 4, 5];
const centers = [];
for (const borocode of boroughs) {
  for (let i = 0; i < perBorough; i += 1) {
    const [found] = await soda("data.cityofnewyork.us", "ji82-xba5", { $select: "latitude,longitude", $where: `borocode=${borocode} AND latitude > 40.4`, $order: ":id", $limit: "1", $offset: String(Math.floor(Math.random() * 1500)) });
    centers.push({ borocode, latitude: Number(found.latitude) + (Math.random() - 0.5) * 0.0008, longitude: Number(found.longitude) + (Math.random() - 0.5) * 0.001 });
  }
}

const report = { checks: 0, failures: 0, perBorough: {} };
function expectNearest(label, borocode, adapterGroup, expectedAll, limit) {
  // `expectedAll`: [{ name, meters }] nearest first, deduplicated, inside the radius, from the raw rows.
  // Socrata's circle is about 0.4% smaller than a geodesic one (stage 5 notes) and the adapter rounds to 10 m,
  // so a place at the edge may be in either list. Checked: (1) every place of the adapter exists in the raw
  // data at the same distance (+-10 m); (2) every one of the nearest places that is clearly inside the
  // radius (98.5%) is in the adapter's answer; (3) the answer is ordered, has no duplicates, and is no longer than the limit.
  const stats = report.perBorough[borocode] ??= { checks: 0, failures: 0 };
  report.checks += 1; stats.checks += 1;
  const got = adapterGroup.places;
  const problems = [];
  for (const place of got) {
    if (!expectedAll.some(item => same(item.name, place.name) && Math.abs(item.meters - place.meters) <= 10)) problems.push(`unknown ${place.name} ${place.meters} m`);
  }
  const wanted = expectedAll.filter(item => item.meters <= adapterGroup.radiusMeters * 0.985).slice(0, limit);
  for (const item of wanted) {
    const present = got.some(place => same(place.name, item.name) && Math.abs(item.meters - place.meters) <= 10);
    // A place can be pushed out of the shown list only by nearer ones.
    if (!present && !(got.length >= limit && got[got.length - 1].meters >= Math.round(item.meters / 10) * 10 - 10)) problems.push(`missing ${item.name} ${Math.round(item.meters)} m`);
  }
  if (got.length > limit) problems.push("too many");
  if (got.some((place, index) => index && place.meters < got[index - 1].meters)) problems.push("not ordered");
  // Two bus stops of one name at one distance are two stops (two directions), not a duplicate.
  if (label !== "bus" && new Set(got.map(place => norm(place.name) + norm(place.address) + place.meters)).size !== got.length) problems.push("duplicate");
  if (problems.length) {
    report.failures += 1; stats.failures += 1;
    console.log("MISMATCH", label, borocode, problems.slice(0, 3).join("; "));
  }
}
// The same name, or the same first 8 letters: two registers write one site a little differently.
const same = (a, b) => norm(a) === norm(b) || (norm(a).length >= 8 && norm(b).length >= 8 && norm(a).slice(0, 8) === norm(b).slice(0, 8));
const dedupe = (items, key) => {
  const seen = new Set();
  return items.sort((a, b) => a.meters - b.meters).filter(item => (seen.has(key(item)) ? false : (seen.add(key(item)), true)));
};

for (const center of centers) {
  const { borocode } = center;
  const building = { bin: "1000000", baseBbl: null, mapPlutoBbl: null, coordinates: { latitude: center.latitude, longitude: center.longitude }, address: null };
  const load = async id => (await registry.get(id).adapter.load(building, AbortSignal.timeout(30_000)));
  const at = (lat, lon) => meters(center, Number(lat), Number(lon));

  // Subway: nearest station complexes within 1.6 km.
  const transit = await load("transit-nearby");
  const complexes = new Map();
  for (const row of data.stations) {
    const d = at(row.gtfs_latitude, row.gtfs_longitude);
    const found = complexes.get(row.complex_id) ?? { key: row.complex_id, name: row.stop_name, meters: d, lines: new Set() };
    if (d < found.meters) { found.meters = d; found.name = row.stop_name; } // the name of the nearest platform record
    for (const route of (row.daytime_routes ?? "").split(" ")) if (route) found.lines.add(route);
    complexes.set(row.complex_id, found);
  }
  const stationList = [...complexes.values()].filter(item => item.meters <= 1605).sort((a, b) => a.meters - b.meters);
  expectNearest("subway", borocode, transit.data.groups[0], stationList, 6);
  transit.data.groups[0].places.forEach(place => {
    const real = stationList.filter(item => norm(item.name) === norm(place.name) && Math.abs(item.meters - place.meters) <= 15);
    if (real.length && !real.some(item => [...item.lines].sort().join() === [...place.tags].sort().join())) { report.failures += 1; console.log("MISMATCH lines", place.name, place.tags); }
  });
  // Bus: stops of the current bundle within 600 m with all their routes.
  const stops = new Map();
  for (const row of data.bus) {
    const d = at(row.latitude, row.longitude);
    if (d > 605) continue;
    const found = stops.get(row.stop_id) ?? { key: row.stop_id, name: row.stop_name, meters: d, routes: new Set() };
    if (row.route_short_name) found.routes.add(row.route_short_name);
    stops.set(row.stop_id, found);
  }
  const busList = [...stops.values()].sort((a, b) => a.meters - b.meters);
  expectNearest("bus", borocode, transit.data.groups[1], busList, 8);
  transit.data.groups[1].places.forEach(place => {
    const real = busList.filter(item => norm(item.name) === norm(place.name) && Math.abs(item.meters - place.meters) <= 15);
    if (real.length && !real.some(item => [...item.routes].sort().join() === [...place.tags].sort().join())) { report.failures += 1; console.log("MISMATCH routes", place.name, place.tags); }
  });

  // Parking: street segments with their meter counts (only when the answer was not cut).
  const parking = await load("parking-nearby");
  const segments = new Map();
  const seen = new Set();
  for (const row of data.meters) {
    const d = at(row.lat, row.long);
    if (d > 400 || seen.has(row.meter_number)) continue;
    seen.add(row.meter_number);
    const name = row.parking_facility_name ? null : `${row.on_street}|${row.from_street}|${row.to_street}|${row.side_of_street}`;
    if (!name) continue;
    const full = `${row.on_street}, between ${row.from_street} and ${row.to_street} (${row.side_of_street} side)`;
    const found = segments.get(name) ?? { key: name, name: full, meters: d, count: 0 };
    found.count += 1; found.meters = Math.min(found.meters, d);
    segments.set(name, found);
  }
  const segmentList = [...segments.values()].sort((a, b) => a.meters - b.meters);
  const parkingGroup = parking.data.groups[0];
  if (!parkingGroup.more) {
    expectNearest("parking", borocode, parkingGroup, segmentList, 10);
    // The sum of meters of the shown segments; Socrata's circle is a little smaller, so a meter within 1% of the edge may be in either.
    const total = parkingGroup.places.reduce((sum, place) => sum + Number(place.note.split(" ")[0]), 0);
    const shown = new Set(parkingGroup.places.map(place => norm(place.name)));
    const countWithin = limit => data.meters.filter(row => !row.parking_facility_name && at(row.lat, row.long) <= limit
      && shown.has(norm(`${row.on_street}, between ${row.from_street} and ${row.to_street} (${row.side_of_street} side)`))).length;
    if (total < countWithin(396) || total > countWithin(404)) { report.failures += 1; console.log("MISMATCH meter counts", total, expected); }
  }

  // Schools, child care, libraries (Facilities Database): nearest places.
  const facilitiesNear = groups => dedupe(data.facilities.filter(row => groups.includes(row.facsubgrp) && row.latitude)
    .map(row => ({ name: row.facname, key: `${norm(row.facname)}|${norm(row.address)}|${row.facsubgrp}`, meters: at(row.latitude, row.longitude) })), item => item.key);
  const schools = await load("schools-nearby");
  expectNearest("schools", borocode, schools.data.groups[0], facilitiesNear(["PUBLIC K-12 SCHOOLS", "CHARTER K-12 SCHOOLS", "NON-PUBLIC K-12 SCHOOLS"]).filter(item => item.meters <= 1205), 10);
  const care = await load("childcare-nearby");
  expectNearest("childcare", borocode, care.data.groups[0], facilitiesNear(["DAY CARE", "DOE UNIVERSAL PRE-KINDERGARTEN", "PRESCHOOLS FOR STUDENTS WITH DISABILITIES"]).filter(item => item.meters <= 1005), 10);

  // Food stores.
  const grocery = await load("groceries-nearby");
  const stores = dedupe(data.food.filter(row => row.georeference?.coordinates && row.dba_name).map(row => ({
    name: row.dba_name, key: `${norm(row.dba_name)}|${norm(`${row.street_number} ${row.street_name}`)}`, feet: Number(row.square_footage),
    meters: at(row.georeference.coordinates[1], row.georeference.coordinates[0]),
  })), item => item.key);
  expectNearest("food stores", borocode, grocery.data.groups[0], stores.filter(item => item.meters <= 805), 10);

  // Health care.
  const health = await load("healthcare-nearby");
  const facilities = dedupe(data.health.filter(row => row.latitude).map(row => ({
    name: row.facility_name, type: row.fac_desc_short, key: `${norm(row.facility_name)}|${norm(row.address1)}`, meters: at(row.latitude, row.longitude),
  })), item => item.key);
  expectNearest("hospitals", borocode, health.data.groups[0], facilities.filter(item => item.type === "HOSP" && item.meters <= 8005), 5);
  expectNearest("clinics", borocode, health.data.groups[1], facilities.filter(item => item.type !== "HOSP" && item.meters <= 2505), 10);

  // Parks, playgrounds, sports: distance to the edge of the published polygon.
  const parks = await load("parks-nearby");
  const near = await soda("data.cityofnewyork.us", "enfh-gkve", {
    $select: "signname,typecategory,multipolygon", $where: `intersects(multipolygon,'${circlePolygon(center, 1300)}') AND (retired IS NULL OR retired=false)`, $limit: "200",
  });
  const polygons = near.filter(row => row.multipolygon).map(row => ({ name: row.signname, type: row.typecategory, meters: polygonDistance(center, row.multipolygon), key: `${norm(row.signname)}` }));
  const parkTypes = new Set(["Flagship Park", "Community Park", "Neighborhood Park", "Nature Area", "Recreational Field/Courts", "Waterfront Facility", "Historic House Park"]);
  expectNearest("parks", borocode, parks.data.groups[0], dedupe(polygons.filter(item => parkTypes.has(item.type) && item.meters <= 1205), item => item.key), 10);
  expectNearest("playgrounds", borocode, parks.data.groups[1], dedupe(polygons.filter(item => ["Playground", "Jointly Operated Playground"].includes(item.type) && item.meters <= 1205), item => item.key), 10);
  const libraries = facilitiesNear(["PUBLIC LIBRARIES"]).filter(item => item.meters <= 2005);
  expectNearest("libraries", borocode, parks.data.groups[3], libraries, 5);
  console.log(["", "Manhattan", "Bronx", "Brooklyn", "Queens", "Staten Island"][borocode].padEnd(14), `${center.latitude.toFixed(4)},${center.longitude.toFixed(4)}`,
    "excluded:", Object.fromEntries([["transit", transit], ["parking", parking], ["schools", schools], ["care", care], ["food", grocery], ["health", health], ["parks", parks]].map(([k, v]) => [k, v.data.excludedRecords])));
}
console.log(JSON.stringify(report, null, 1));
process.exitCode = report.failures ? 1 : 0;
