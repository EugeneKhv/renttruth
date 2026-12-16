// Reconstruction analysis of the ranges (0-9, 10-19, ...) of "nypd-neighborhood-crime".
// Real incident rows of one area per borough are downloaded and counted locally for a lattice of
// building-like centres (nothing is stored). Each centre publishes one range per category and no total.
// The script measures what an observer who reads the answers of NEIGHBOURING centres can learn about the
// exact value behind a range: a centre whose neighbour shows another range is next to a boundary, and the
// estimator "the value is the edge of my range that faces the neighbour" is tried against the true value.
// This is a measurement of one simple attack, not a proof of anonymity.
// Usage: [SPACING=25] [AREA=600] node privacy-crime.mjs
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const { createGateway } = await import(new URL("gateway.ts", root).href);
const { createBlockRegistry } = await import(new URL("registry.ts", root).href);
const { crimeCategories, rangeOf, rangeWidth } = await import(new URL("nypd-crime.ts", root).href);
const adapter = createBlockRegistry({ gateway: createGateway({ requestsPerMinute: 100_000 }) }).get("nypd-neighborhood-crime").adapter;
const spacing = Number(process.env.SPACING ?? 25);
const area = Number(process.env.AREA ?? 600);
const keys = crimeCategories.flatMap(category => category.keyCodes);
const categoryOf = new Map(crimeCategories.flatMap(category => category.keyCodes.map(code => [code, category.id])));
const ids = crimeCategories.map(category => category.id);

async function soda(dataset, params) {
  const url = new URL(`https://data.cityofnewyork.us/resource/${dataset}.json`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
    if (response.ok) return response.json();
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error(`${dataset} failed`);
}
const mPerLat = 111_194.9;
const mPerLon = lat => 111_194.9 * Math.cos(lat * Math.PI / 180);


const boroughs = ["MANHATTAN", "BRONX", "BROOKLYN", "QUEENS", "STATEN ISLAND"];
const total = { cells: 0, exposed: 0, exact: 0, withinOne: 0, offsetHistogram: new Array(rangeWidth).fill(0), bothSides: 0 };
const perBorough = {};
for (const borough of boroughs) {
  const [found] = await soda("5uac-w243", { $select: "latitude,longitude", $where: `boro_nm='${borough}' AND latitude IS NOT NULL AND latitude!='0.0'`, $order: ":id", $limit: "1", $offset: String(Math.floor(Math.random() * 8_000)) });
  const lat0 = Number(found.latitude), lon0 = Number(found.longitude);
  const probe = await adapter.load({ bin: "1", baseBbl: null, mapPlutoBbl: null, coordinates: { latitude: lat0, longitude: lon0 }, address: null }, AbortSignal.timeout(30_000));
  const { from, to } = probe.data.period;
  const reach = area / 2 + 520;
  const dLat = reach / mPerLat, dLon = reach / mPerLon(lat0);
  const points = [];
  for (const dataset of ["qgea-i56i", "5uac-w243"]) {
    const part = await soda(dataset, {
      $select: "cmplnt_num,ky_cd,latitude,longitude",
      $where: `rpt_dt>='${from}' AND rpt_dt<='${to}T23:59:59' AND ky_cd in(${keys.map(code => `'${code}'`).join(",")}) AND latitude>'${lat0 - dLat}' AND latitude<'${lat0 + dLat}' AND longitude>'${lon0 - dLon}' AND longitude<'${lon0 + dLon}'`,
      $order: ":id", $limit: "100000",
    });
    for (const item of part) points.push({ y: (Number(item.latitude) - lat0) * mPerLat, x: (Number(item.longitude) - lon0) * mPerLon(lat0), category: ids.indexOf(categoryOf.get(item.ky_cd)) });
  }
  const n = Math.floor(area / spacing) + 1;
  const exact = new Map();
  for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) {
    const cx = -area / 2 + i * spacing, cy = -area / 2 + j * spacing, counts = new Array(ids.length).fill(0);
    for (const point of points) if (point.category >= 0 && (point.x - cx) ** 2 + (point.y - cy) ** 2 <= 250_000) counts[point.category] += 1;
    exact.set(`${i},${j}`, counts);
  }
  const local = { cells: 0, exposed: 0, exact: 0, withinOne: 0, bothSides: 0 };
  for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) {
    exact.get(`${i},${j}`).forEach((value, c) => {
      local.cells += 1;
      total.offsetHistogram[value - rangeOf(value).from] += 1;
      const mine = rangeOf(value);
      let lower = false, higher = false;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const other = exact.get(`${i + di},${j + dj}`)?.[c];
        if (other === undefined) continue;
        const range = rangeOf(other);
        if (range.from < mine.from) lower = true;
        if (range.from > mine.from) higher = true;
      }
      if (!lower && !higher) return;
      local.exposed += 1;
      if (lower && higher) { local.bothSides += 1; return; } // no single edge to guess
      const guess = lower ? mine.from : mine.to;
      if (guess === value) local.exact += 1;
      if (Math.abs(guess - value) <= 1) local.withinOne += 1;
    });
  }
  perBorough[borough] = { points: points.length, ...local };
  for (const key of Object.keys(local)) total[key] += local[key];
}
const pct = (a, b) => (b ? `${(100 * a / b).toFixed(1)}%` : "n/a");
const baseline = Math.max(...total.offsetHistogram) / total.cells;
const oneSided = total.exposed - total.bothSides;
console.log(JSON.stringify({ spacingMeters: spacing, areaMeters: area, perBorough }, null, 1));
console.log(`Published cells (category x centre): ${total.cells}`);
console.log(`Cells next to a boundary (a neighbour within one step shows another range): ${total.exposed} (${pct(total.exposed, total.cells)}); with neighbours on both sides: ${total.bothSides}`);
console.log(`Edge guess exactly right: ${total.exact}/${oneSided} (${pct(total.exact, oneSided)}); within 1: ${pct(total.withinOne, oneSided)}`);
console.log(`Best constant guess inside a range, no neighbour information: ${pct(Math.max(...total.offsetHistogram), total.cells)} (offset histogram ${total.offsetHistogram.join(",")})`);
void baseline;
