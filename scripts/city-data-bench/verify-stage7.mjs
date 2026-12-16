// Compares the stage 7 blocks (building information, environmental factors, flood zone) with an independent
// computation on RAW rows of the same real datasets: whole datasets are downloaded here (nothing is stored),
// distances to lines are computed from the published geometry. Buildings are taken in all five boroughs and
// their BIN, tax lot (BBL) and coordinates are cross-checked between HPD, PLUTO and the permit data. Real
// requests, no token.   Usage: [PER_BOROUGH=3] node verify-stage7.mjs
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const { createGateway } = await import(new URL("gateway.ts", root).href);
const { createBlockRegistry } = await import(new URL("registry.ts", root).href);
const registry = createBlockRegistry({ gateway: createGateway({ requestsPerMinute: 100_000 }) });
const perBorough = Number(process.env.PER_BOROUGH ?? 3);
const NYC = "data.cityofnewyork.us";

async function soda(dataset, params, host = NYC) {
  const url = new URL(`https://${host}/resource/${dataset}.json`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (response.ok) return response.json();
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`${dataset} failed`);
}
async function all(dataset, where, select, pageSize = 20_000) {
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await soda(dataset, { $select: select, $where: where, $order: ":id", $limit: String(pageSize), $offset: String(offset) });
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}
const norm = value => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const haversine = (a, lat, lon) => {
  const rad = Math.PI / 180, dLat = (lat - a.latitude) * rad, dLon = (lon - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(lat * rad) * Math.sin(dLon / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(h));
};
// Distance from a point to a GeoJSON MultiLineString (equirectangular metres around the point).
function lineDistance(point, geometry) {
  const kx = 111_194.9 * Math.cos(point.latitude * Math.PI / 180), ky = 111_194.9;
  let best = Infinity;
  for (const line of geometry?.coordinates ?? []) {
    const pts = line.map(([lon, lat]) => [(lon - point.longitude) * kx, (lat - point.latitude) * ky]);
    for (let i = 0; i < pts.length - 1; i += 1) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
      const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
      const t = len === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len));
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
    if (pts.length === 1) best = Math.min(best, Math.hypot(pts[0][0], pts[0][1]));
  }
  return best;
}

let checks = 0, failures = 0;
const failed = [];
function check(label, ok, detail = "") {
  checks += 1;
  if (!ok) { failures += 1; failed.push(`${label} ${detail}`); }
}
function expectNearest(label, borough, places, raw, limit, radius, tolerance = 12) {
  const byName = new Map(raw.map(item => [norm(item.name), item]));
  for (const place of places) {
    const found = byName.get(norm(place.name)) ?? [...byName.values()].find(item => Math.abs(item.meters - place.meters) <= tolerance && norm(item.name).startsWith(norm(place.name).slice(0, 8)));
    check(`${label} ${borough}: "${place.name}" exists in the raw data`, !!found);
    if (found) check(`${label} ${borough}: "${place.name}" distance`, Math.abs(found.meters - place.meters) <= tolerance, `${found.meters.toFixed(0)} vs ${place.meters}`);
  }
  check(`${label} ${borough}: nearest first`, places.every((place, index) => index === 0 || places[index - 1].meters <= place.meters));
  const shown = new Set(places.map(place => norm(place.name)));
  const reach = places.length >= limit ? places[places.length - 1].meters - tolerance : radius * 0.985;
  for (const item of raw.filter(row => row.meters <= Math.min(reach, radius * 0.985))) {
    check(`${label} ${borough}: nearby "${item.name}" (${item.meters.toFixed(0)} m) is listed`, shown.has(norm(item.name)) || places.length >= limit && item.meters >= reach - tolerance);
  }
}

console.log("Downloading the datasets for the independent computation ...");
const data = {
  highways: await all("inkn-q76z", "rw_type=2", "street_name,the_geom", 5_000),
  rails: await all("anc7-97cy", "feat_code in('2400','2410','2420','2440')", "feat_code,name,the_geom", 5_000),
  facilities: await all("ji82-xba5", "factype in('FIREHOUSE','HOSPITAL','ACUTE CARE HOSPITAL','CEMETERY')", "facname,factype,latitude,longitude"),
  industrial: await all("64uk-42ks", "landuse=6", "address,latitude,longitude"),
};
console.log(Object.entries(data).map(([name, rows]) => `${name}=${rows.length}`).join(" "));

const railKinds = { 2400: "Railroad at ground level", 2410: "Elevated railroad or elevated subway line", 2420: "Railroad on an embankment", 2440: "Railroad in an open cut" };
const today = new Date().toISOString().slice(0, 10);
const since = `${Number(today.slice(0, 4)) - 3}${today.slice(4)}`;
let pairs = 0, multiLot = 0;
for (let borough = 1; borough <= 5; borough += 1) {
  const regs = await soda("tesw-yqqr", { $where: `boroid=${borough} AND lastregistrationdate>'2025-06-01' AND bin>0`, $order: ":id", $limit: String(perBorough), $offset: String(100 + borough * 211) });
  for (const reg of regs) {
    const lot = `${reg.boroid}${String(reg.block).padStart(5, "0")}${String(reg.lot).padStart(4, "0")}`;
    const bin = String(reg.bin);
    const [pluto] = await soda("64uk-42ks", { $where: `bbl='${lot}'`, $limit: "2" });
    if (!pluto?.latitude) continue;
    const point = { latitude: Number(pluto.latitude), longitude: Number(pluto.longitude) };
    const building = { bin, baseBbl: lot, mapPlutoBbl: lot, coordinates: point, address: null };
    const run = async id => registry.get(id).adapter.load(building, AbortSignal.timeout(20_000));
    const tag = `b${borough}/${bin}`;
    pairs += 1;

    // BIN / BBL: HPD building and registration of the same BIN agree on block and lot, and with the tax lot used.
    const hpdRows = await soda("kj4p-ruqc", { $where: `bin='${bin}'`, $limit: "5" });
    const activeRows = hpdRows.filter(row => row.recordstatus === "Active");
    const hpd = activeRows.length === 1 ? activeRows[0] : undefined;
    check(`${tag}: HPD building is on the same tax lot as its registration`, !hpd || (String(hpd.block) === String(reg.block) && String(hpd.lot) === String(reg.lot)));

    // Characteristics.
    const characteristics = (await run("building-characteristics")).data;
    check(`${tag}: lot facts are for the lot of the building`, characteristics.lot?.bbl === lot);
    const n = value => (Number(value) > 0 ? Number(value) : null);
    check(`${tag}: year built`, characteristics.lot?.yearBuilt === n(pluto.yearbuilt));
    check(`${tag}: residential units`, characteristics.lot?.residentialUnits === Number(pluto.unitsres));
    check(`${tag}: floors`, (characteristics.lot?.floors ?? null) === (n(pluto.numfloors) === null ? null : Math.round(Number(pluto.numfloors) * 10) / 10));
    check(`${tag}: alteration years`, JSON.stringify(characteristics.lot?.alteredYears) === JSON.stringify([...new Set([pluto.yearalter1, pluto.yearalter2].map(Number).filter(v => v >= 1600))].sort((a, b) => a - b)));
    if (Number(pluto.numbldgs) > 1) { multiLot += 1; check(`${tag}: a lot with several buildings is reported as such`, characteristics.lot?.buildingsOnLot === Number(pluto.numbldgs)); }
    if (hpd) {
      check(`${tag}: HPD stories and units`, [["stories", "legalstories"], ["classAUnits", "legalclassa"], ["classBUnits", "legalclassb"]].every(([key, column]) => characteristics.building?.[key] === (hpd[column] === undefined ? null : Number(hpd[column]))));
    }

    // Registration.
    const registration = (await run("building-registration")).data;
    check(`${tag}: registration dates`, registration.lastRegistered === reg.lastregistrationdate.slice(0, 10) && registration.validUntil === reg.registrationenddate.slice(0, 10));
    const contacts = await soda("feu5-w2e2", { $where: `registrationid='${reg.registrationid}'`, $limit: "200" });
    const expectedAgents = [...new Set(contacts.filter(c => c.type === "Agent" && c.corporationname && !c.firstname && !c.lastname).map(c => norm(c.corporationname)))];
    check(`${tag}: managing agents are businesses of type Agent`, registration.agents.every(name => expectedAgents.includes(norm(name))), `${registration.agents} vs ${expectedAgents}`);
    check(`${tag}: all (up to 3) agent businesses are listed`, registration.agents.length === Math.min(3, expectedAgents.length));
    const people = contacts.filter(c => c.firstname || c.lastname).flatMap(c => [c.firstname, c.lastname]).filter(name => name && name.length > 3);
    check(`${tag}: no person named in the registration data`, !people.some(name => norm(JSON.stringify(registration)).includes(norm(name))));
    if (hpd) check(`${tag}: management program`, registration.managementProgram === (hpd.managementprogram ?? null));

    // Energy.
    const energy = (await run("building-energy")).data;
    const rawEnergy = await soda("5zyy-y8am", { $select: "report_year,property_id,energy_star_score,site_eui_kbtu_ft", $where: `nyc_borough_block_and_lot='${lot}'`, $limit: "100" });
    check(`${tag}: energy properties`, energy.properties.length === Math.min(5, new Set(rawEnergy.map(row => row.property_id)).size));
    for (const row of rawEnergy) {
      const found = energy.properties.flatMap(property => property.reports).find(report => report.year === Number(row.report_year));
      if (found && Number(row.energy_star_score) >= 1 && Number(row.energy_star_score) <= 100 && energy.properties.length === 1) check(`${tag}: energy score ${row.report_year}`, found.energyStarScore === Number(row.energy_star_score) || rawEnergy.filter(r => r.report_year === row.report_year).length > 1);
    }

    // Permits.
    const permits = (await run("building-permits")).data;
    const rawPermits = await all("rbx6-tga4", `bin='${bin}' AND issued_date>='${since}T00:00:00.000'`, "work_type,permit_status,issued_date");
    check(`${tag}: permit count`, permits.total === rawPermits.length, `${permits.total} vs ${rawPermits.length}`);
    check(`${tag}: permits not signed off`, permits.notSignedOff === rawPermits.filter(row => row.permit_status === "Permit Issued").length);
    check(`${tag}: latest permit`, permits.latestIssued === (rawPermits.map(row => row.issued_date.slice(0, 10)).sort().pop() ?? null));

    // Environment.
    const environment = (await run("environment-nearby")).data;
    const groups = Object.fromEntries(environment.groups.map(group => [group.id, group]));
    const highwayRaw = Object.values(Object.groupBy(data.highways, row => row.street_name)).map(rows => ({ name: rows[0].street_name, meters: Math.min(...rows.map(row => lineDistance(point, row.the_geom))) })).filter(item => item.meters <= 405);
    expectNearest("highways", tag, groups.highways.places, highwayRaw, 5, 400);
    const railRaw = Object.values(Object.groupBy(data.rails, row => `${row.name}|${row.feat_code}`)).map(rows => ({ name: `${/^no name$/i.test(rows[0].name ?? "") ? "Unnamed line" : rows[0].name ?? "Unnamed line"}|${railKinds[rows[0].feat_code]}`, key: `${rows[0].name}|${rows[0].feat_code}`, meters: Math.min(...rows.map(row => lineDistance(point, row.the_geom))) })).filter(item => item.meters <= 405);
    // The same name at several kinds is several lines: compare by name and distance.
    expectNearest("rail", tag, groups.rail.places.map(place => ({ ...place, name: `${place.name}|${place.tags[0]}` })), railRaw, 6, 400);
    const facilityRaw = type => data.facilities.filter(row => type.includes(row.factype) && Number.isFinite(Number(row.latitude))).map(row => ({ name: row.facname, meters: haversine(point, Number(row.latitude), Number(row.longitude)) })).filter(item => item.meters <= 505);
    expectNearest("fire stations", tag, groups.fire_stations.places, facilityRaw(["FIREHOUSE"]), 5, 500);
    expectNearest("hospitals", tag, groups.hospitals.places, facilityRaw(["HOSPITAL", "ACUTE CARE HOSPITAL"]), 5, 500);
    expectNearest("cemeteries", tag, groups.cemeteries.places, facilityRaw(["CEMETERY"]), 5, 500);
    const industrialRaw = data.industrial.filter(row => Number.isFinite(Number(row.latitude))).map(row => ({ name: row.address, meters: haversine(point, Number(row.latitude), Number(row.longitude)) })).filter(item => item.meters <= 305);
    expectNearest("industrial", tag, groups.industrial.places, industrialRaw, 5, 300);
    // Construction: count the rows of the square (not an aggregate), independently of the aggregate query.
    const dl = 200 / 110_540, dn = 200 / (111_320 * Math.cos(point.latitude * Math.PI / 180));
    const rawBox = await all("rbx6-tga4", `permit_status='Permit Issued' AND expired_date>='${today}T00:00:00.000' AND latitude between ${point.latitude - dl} and ${point.latitude + dl} AND longitude between ${point.longitude - dn} and ${point.longitude + dn}`, "bin,work_type");
    check(`${tag}: construction permits`, environment.construction?.permits === rawBox.length, `${environment.construction?.permits} vs ${rawBox.length}`);
    check(`${tag}: construction buildings`, environment.construction?.buildings === new Set(rawBox.map(row => row.bin)).size);

    // Flood zone: the same point asked again with another geometry encoding and all fields.
    const flood = (await run("flood-zone")).data;
    const fema = await (await fetch(`https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query?geometry=${encodeURIComponent(JSON.stringify({ x: point.longitude, y: point.latitude, spatialReference: { wkid: 4326 } }))}&geometryType=esriGeometryPoint&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=false&f=json`)).json();
    const zones = (fema.features ?? []).map(feature => feature.attributes);
    check(`${tag}: flood zone`, zones.length === 0 ? flood.zone === null : zones.some(zone => zone.FLD_ZONE === flood.zone), `${flood.zone} vs ${zones.map(zone => zone.FLD_ZONE)}`);
    check(`${tag}: special flood hazard area`, zones.length === 0 ? flood.specialFloodHazardArea === null : flood.specialFloodHazardArea === zones.some(zone => zone.SFHA_TF === "T"));
  }
}
console.log(JSON.stringify({ buildings: pairs, lotsWithSeveralBuildings: multiLot, checks, failures, failed: failed.slice(0, 25) }, null, 1));
process.exitCode = failures ? 1 : 0;
