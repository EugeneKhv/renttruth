// Timing, request count, transferred bytes and memory of the "Neighborhood & Amenities" blocks against the
// real datasets (no token), and the size of the compact local snapshots that were considered.
// Usage: [N=30] [SNAPSHOTS=1] node bench-amenities.mjs
import zlib from "node:zlib";

const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const { createGateway } = await import(new URL("gateway.ts", root).href);
const { createBlockRegistry } = await import(new URL("registry.ts", root).href);
const wanted = Number(process.env.N ?? 30);
const ids = ["transit-nearby", "parking-nearby", "schools-nearby", "childcare-nearby", "groceries-nearby", "healthcare-nearby", "parks-nearby"];

let requests = 0, bytes = 0;
const counting = async (url, init) => {
  requests += 1;
  const response = await fetch(url, init);
  const text = await response.clone().text();
  bytes += Buffer.byteLength(text);
  return response;
};
const registry = () => createBlockRegistry({ gateway: createGateway({ fetch: counting, requestsPerMinute: 100_000 }) });
const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))];

async function soda(host, dataset, params) {
  const url = new URL(`https://${host}/resource/${dataset}.json`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return (await fetch(url, { signal: AbortSignal.timeout(120_000) })).json();
}
const centers = [];
for (let i = 0; i < wanted; i += 1) {
  const [found] = await soda("data.cityofnewyork.us", "ji82-xba5", { $select: "latitude,longitude", $where: `borocode=${(i % 5) + 1} AND latitude > 40.4`, $order: ":id", $limit: "1", $offset: String(Math.floor(Math.random() * 1500)) });
  centers.push({ latitude: Number(found.latitude), longitude: Number(found.longitude) });
}
const building = coordinates => ({ bin: "1000000", baseBbl: null, mapPlutoBbl: null, coordinates, address: null });

console.log(`Per block, ${wanted} points in 5 boroughs, one load at a time:`);
const shared = registry();
for (const id of ids) {
  const times = [], failures = [];
  requests = 0; bytes = 0;
  for (const point of centers) {
    const start = Date.now();
    try {
      await shared.get(id).adapter.load(building(point), AbortSignal.timeout(10_000));
      times.push(Date.now() - start);
    } catch (error) {
      failures.push(error?.kind ?? String(error));
    }
  }
  console.log(id.padEnd(18), `ok=${times.length}/${wanted}`, `median=${quantile(times, 0.5)} ms`, `p95=${quantile(times, 0.95)} ms`, `max=${Math.max(...times)} ms`,
    `requests/load=${(requests / wanted).toFixed(1)}`, `KB/load=${(bytes / wanted / 1024).toFixed(1)}`, failures.length ? `errors=${failures.join(",")}` : "");
}

console.log("\nA page with all seven blocks, two at a time (the page queue), per building:");
const pages = [];
const heapBefore = process.memoryUsage().heapUsed;
for (const point of centers.slice(0, 10)) {
  const app = registry();
  const start = Date.now();
  let first = 0, failed = 0;
  const queue = [...ids];
  await Promise.all([0, 1].map(async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      try { await app.get(id).adapter.load(building(point), AbortSignal.timeout(10_000)); } catch { failed += 1; }
      first ||= Date.now() - start;
    }
  }));
  pages.push({ first, all: Date.now() - start, failed });
}
console.log(`first block: median ${quantile(pages.map(p => p.first), 0.5)} ms; all seven: median ${quantile(pages.map(p => p.all), 0.5)} ms, p95 ${quantile(pages.map(p => p.all), 0.95)} ms, max ${Math.max(...pages.map(p => p.all))} ms; failed blocks ${pages.reduce((s, p) => s + p.failed, 0)}/${pages.length * 7}`);
console.log(`heap growth over the runs: ${((process.memoryUsage().heapUsed - heapBefore) / 1048576).toFixed(1)} MB (no cache involved)`);

if (process.env.SNAPSHOTS) {
  console.log("\nCompact snapshots (only the fields a block needs), measured in this process:");
  async function all(host, dataset, where, select) {
    const rows = [];
    for (let offset = 0; ; offset += 20_000) {
      const page = await soda(host, dataset, { $select: select, $where: where, $order: ":id", $limit: "20000", $offset: String(offset) });
      rows.push(...page);
      if (page.length < 20_000) return rows;
    }
  }
  const sets = [
    ["Subway stations (Open NY, confirmed)", "data.ny.gov", "39hk-dx4f", "complex_id IS NOT NULL", "complex_id,stop_name,daytime_routes,structure,ada,gtfs_latitude,gtfs_longitude"],
    ["Subway entrances (Open NY, confirmed)", "data.ny.gov", "i9wp-a4ja", "complex_id IS NOT NULL", "complex_id,entry_allowed,entrance_latitude,entrance_longitude"],
    ["Bus stops, current bundle (Open NY, confirmed)", "data.ny.gov", "2ucp-7wg5", "in_effect='true'", "stop_id,stop_name,route_short_name,latitude,longitude"],
    ["Retail food stores, 5 counties (Open NY, confirmed)", "data.ny.gov", "9a8c-vfzj", "operation_type='Store' AND county in('NEW YORK','KINGS','QUEENS','BRONX','RICHMOND')", "license_number,dba_name,street_number,street_name,square_footage,georeference"],
    ["Parking meters, active (NYC, assumed: not stored)", "data.cityofnewyork.us", "693u-uax6", "status='Active'", "meter_number,parking_facility_name,on_street,from_street,to_street,side_of_street,meter_hours,lat,long"],
    ["Facilities: schools, child care, libraries (NYC, assumed: not stored)", "data.cityofnewyork.us", "ji82-xba5", "facsubgrp in('PUBLIC K-12 SCHOOLS','CHARTER K-12 SCHOOLS','NON-PUBLIC K-12 SCHOOLS','DAY CARE','DOE UNIVERSAL PRE-KINDERGARTEN','PRESCHOOLS FOR STUDENTS WITH DISABILITIES','PUBLIC LIBRARIES')", "facname,address,factype,facsubgrp,latitude,longitude"],
    ["Hospitals and clinics (NYS Health, assumed: not stored)", "health.data.ny.gov", "vn5v-hh5r", "fac_desc_short in('HOSP','DTC','DTC-EC','HOSP-EC') AND county in('New York','Kings','Queens','Bronx','Richmond')", "facility_name,fac_desc_short,address1,latitude,longitude"],
  ];
  let total = 0, totalGzip = 0;
  for (const [label, host, dataset, where, select] of sets) {
    const before = process.memoryUsage().heapUsed;
    const rows = await all(host, dataset, where, select);
    const json = JSON.stringify(rows);
    const size = Buffer.byteLength(json), gzip = zlib.gzipSync(json).length;
    const heap = process.memoryUsage().heapUsed - before;
    console.log(label.padEnd(72), `${rows.length} rows`, `${(size / 1024).toFixed(0)} KB JSON`, `${(gzip / 1024).toFixed(0)} KB gzip`, `~${(heap / 1024).toFixed(0)} KB heap`);
    if (label.includes("confirmed")) { total += size; totalGzip += gzip; }
  }
  console.log(`Sets with confirmed terms together: ${(total / 1024).toFixed(0)} KB JSON, ${(totalGzip / 1024).toFixed(0)} KB gzip`);
}
