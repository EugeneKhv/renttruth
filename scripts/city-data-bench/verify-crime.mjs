// Compares the aggregates of the block "nypd-neighborhood-crime" with an independent count of the
// RAW rows of the same real datasets: rows inside a bounding box are downloaded and counted here with
// a haversine distance (nothing is stored). Covers the five boroughs, the radius boundary, the overlap
// of the two datasets and the published ranges. Real requests, no token.
// Usage: [PER_BOROUGH=3] node verify-crime.mjs
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const { createGateway } = await import(new URL("gateway.ts", root).href);
const { createBlockRegistry } = await import(new URL("registry.ts", root).href);
const { crimeCategories, rangeOf } = await import(new URL("nypd-crime.ts", root).href);
const adapter = createBlockRegistry({ gateway: createGateway({ requestsPerMinute: 100_000 }) }).get("nypd-neighborhood-crime").adapter;
const perBorough = Number(process.env.PER_BOROUGH ?? 3);
const keyList = crimeCategories.flatMap(category => category.keyCodes);
const categoryOf = new Map(crimeCategories.flatMap(category => category.keyCodes.map(code => [code, category.id])));

async function soda(dataset, params) {
  const url = new URL(`https://data.cityofnewyork.us/resource/${dataset}.json`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (response.ok) return response.json();
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error(`${dataset} failed`);
}
const meters = (lat1, lon1, lat2, lon2) => {
  const rad = Math.PI / 180, dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(a));
};

const boroughs = ["MANHATTAN", "BRONX", "BROOKLYN", "QUEENS", "STATEN ISLAND"];
const centers = [];
for (const borough of boroughs) {
  for (let i = 0; i < perBorough; i += 1) {
    const offset = Math.floor(Math.random() * 8_000);
    const [found] = await soda("5uac-w243", { $select: "latitude,longitude", $where: `boro_nm='${borough}' AND latitude IS NOT NULL AND latitude!='0.0'`, $order: ":id", $limit: "1", $offset: String(offset) });
    // A point near an incident, like a building next to a street: shifted by up to about 40 m.
    centers.push({ borough, latitude: Number(found.latitude) + (Math.random() - 0.5) * 0.0007, longitude: Number(found.longitude) + (Math.random() - 0.5) * 0.0009 });
  }
}

const report = { checked: 0, mismatches: 0, outsideBand: 0, duplicates: 0, perBorough: {} };
for (const center of centers) {
  const { latitude: lat, longitude: lon, borough } = center;
  const result = await adapter.load({ bin: "1000000", baseBbl: null, mapPlutoBbl: null, coordinates: { latitude: lat, longitude: lon }, address: null }, AbortSignal.timeout(30_000));
  const { from, to } = result.data.period;
  const dLat = 0.0058, dLon = 0.0078; // a little more than 500 m
  const box = `latitude>'${lat - dLat}' AND latitude<'${lat + dLat}' AND longitude>'${lon - dLon}' AND longitude<'${lon + dLon}'`;
  const seen = new Map();
  const rows = [];
  for (const dataset of ["qgea-i56i", "5uac-w243"]) {
    // Independent filter: by report date and key code only; the split between datasets is NOT assumed.
    const part = await soda(dataset, {
      $select: "cmplnt_num,ky_cd,rpt_dt,latitude,longitude",
      $where: `rpt_dt>='${from}' AND rpt_dt<='${to}T23:59:59' AND ky_cd in(${keyList.map(code => `'${code}'`).join(",")}) AND ${box}`,
      $order: ":id", $limit: "100000",
    });
    for (const item of part) {
      if (seen.has(item.cmplnt_num)) { report.duplicates += 1; continue; }
      seen.set(item.cmplnt_num, dataset);
      rows.push(item);
    }
  }
  const expected = radius => {
    const counts = Object.fromEntries(crimeCategories.map(category => [category.id, 0]));
    for (const item of rows) {
      const category = categoryOf.get(item.ky_cd);
      if (category && meters(lat, lon, Number(item.latitude), Number(item.longitude)) <= radius) counts[category] += 1;
    }
    return counts;
  };
  const exact = expected(500), low = expected(495), high = expected(505);
  const near = rows.filter(item => Math.abs(meters(lat, lon, Number(item.latitude), Number(item.longitude)) - 500) <= 5).length;
  for (const { category, range } of result.data.categories) {
    report.checked += 1;
    const stats = report.perBorough[borough] ??= { checked: 0, mismatches: 0 };
    stats.checked += 1;
    if (rangeOf(exact[category]).from !== range.from) {
      stats.mismatches += 1;
      report.mismatches += 1;
      console.log("MISMATCH", borough, category, "adapter range", `${range.from}-${range.to}`, "raw", exact[category], `[495 m: ${low[category]}, 505 m: ${high[category]}]`);
    }
    // The published range must be compatible with the counts at 495 and 505 m.
    if (range.from > high[category] || range.to < low[category]) report.outsideBand += 1;
  }
  console.log(borough.padEnd(14), `${lat.toFixed(5)},${lon.toFixed(5)}`, `rows in box ${rows.length}`, `within 5 m of the edge ${near}`,
    result.data.categories.map(item => `${item.category}=${`${item.range.from}-${item.range.to}`}`).join(" "));
}
console.log(JSON.stringify({ ...report, note: "duplicates = same complaint number seen in both datasets or twice" }, null, 1));
process.exitCode = report.mismatches || report.duplicates ? 1 : 0;
