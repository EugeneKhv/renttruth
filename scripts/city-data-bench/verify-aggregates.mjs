// Compares the aggregates of the stage 4 blocks with an independent count of the RAW rows of the
// same REAL Socrata datasets (rows are downloaded and counted here, nothing is stored).
// Usage: [N=15] node verify-aggregates.mjs sample.json
import fs from "node:fs";

const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const { createGateway } = await import(new URL("gateway.ts", root).href);
const { createBlockRegistry } = await import(new URL("registry.ts", root).href);
const registry = createBlockRegistry({ gateway: createGateway({ requestsPerMinute: 100_000 }) });
const sample = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).slice(0, Number(process.env.N ?? 15));
const now = new Date();
const from = new Date(Date.UTC(now.getUTCFullYear() - 5, now.getUTCMonth(), now.getUTCDate())).toISOString().slice(0, 10);

async function rows(dataset, where, select) {
  const url = new URL(`https://data.cityofnewyork.us/resource/${dataset}.json`);
  url.searchParams.set("$select", select);
  url.searchParams.set("$where", where);
  url.searchParams.set("$order", ":id");
  url.searchParams.set("$limit", "50000");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${dataset} ${response.status}`);
  return response.json();
}
const lotOf = (boro, block, lot) => `${boro}${String(Number(block)).padStart(5, "0")}${String(Number(lot)).padStart(4, "0")}`;
const compact = from.replaceAll("-", "");
const results = [];
const check = (block, bin, name, expected, actual) => {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  results.push({ block, bin, name, ok });
  if (!ok) console.log("MISMATCH", block, bin, name, JSON.stringify(expected), JSON.stringify(actual));
};

for (const { bin, bbl } of sample) {
  const building = { bin, baseBbl: bbl, mapPlutoBbl: bbl, coordinates: null, address: null };
  const load = async id => (await registry.get(id).adapter.load(building, AbortSignal.timeout(20_000))).data;

  // DOB: active counts of the three datasets, by raw rows.
  const dob = await load("dob-violations");
  const bis = await rows("3h2n-5cm9", `bin='${bin}'`, "isn_dob_bis_viol,boro,block,lot,violation_category,issue_date,disposition_date");
  const own = bis.filter(r => lotOf(r.boro, r.block, r.lot) === bbl);
  check("dob-violations", bin, "bis active", own.filter(r => r.violation_category?.toUpperCase().includes("ACTIVE")).length, dob.sources[0].active);
  check("dob-violations", bin, "bis closed in period", own.filter(r => !r.violation_category?.toUpperCase().includes("ACTIVE")
    && (r.disposition_date ? r.disposition_date >= compact : r.issue_date >= compact)).length,
    dob.sources[0].closedInPeriod.reduce((s, x) => s + x.count, 0));
  const ecb = await rows("6bgk-3dad", `bin='${bin}'`, "ecb_violation_number,boro,block,lot,ecb_violation_status,issue_date,severity");
  const ecbOwn = ecb.filter(r => lotOf(r.boro, r.block, r.lot) === bbl);
  check("dob-violations", bin, "ecb active", new Set(ecbOwn.filter(r => r.ecb_violation_status === "ACTIVE").map(r => r.ecb_violation_number)).size, dob.sources[1].active);
  check("dob-violations", bin, "ecb active hazardous", new Set(ecbOwn.filter(r => r.ecb_violation_status === "ACTIVE"
    && ["HAZARDOUS", "CLASS - 1"].includes(String(r.severity).toUpperCase())).map(r => r.ecb_violation_number)).size, dob.sources[1].activeHazardous);
  const now2 = await rows("855j-jady", `bin='${bin}'`, "violation_number,bbl,violation_status");
  check("dob-violations", bin, "dob-now active", new Set(now2.filter(r => r.bbl === bbl && r.violation_status === "Active").map(r => r.violation_number)).size, dob.sources[2].active);

  // DOB complaints
  const complaints = await load("dob-complaints");
  const raw = await rows("eabe-havv", `bin='${bin}'`, "complaint_number,status,date_entered");
  const monthStart = from.slice(8) === "01" ? from : new Date(Date.UTC(+from.slice(0, 4), +from.slice(5, 7), 1)).toISOString().slice(0, 10);
  const entered = r => { const [m, d, y] = r.date_entered.split("/"); return `${y}-${m}-${d}`; };
  check("dob-complaints", bin, "active", new Set(raw.filter(r => r.status === "ACTIVE").map(r => r.complaint_number)).size, complaints.active.reduce((s, x) => s + x.count, 0));
  check("dob-complaints", bin, "closed in period", new Set(raw.filter(r => r.status === "CLOSED" && entered(r) >= monthStart).map(r => r.complaint_number)).size, complaints.closed.reduce((s, x) => s + x.count, 0));

  // Vacate orders
  const vacate = await load("hpd-vacate-orders");
  const vraw = await rows("tb8q-a3ar", `bin=${bin}`, "vacate_order_number,actual_rescind_date,bbl");
  const vown = new Map(vraw.filter(r => r.bbl === bbl).map(r => [r.vacate_order_number, r]));
  check("hpd-vacate-orders", bin, "without rescind date", [...vown.values()].filter(r => !r.actual_rescind_date).length, vacate.withoutRescindDate.length);
  check("hpd-vacate-orders", bin, "rescinded in period", [...vown.values()].filter(r => r.actual_rescind_date && r.actual_rescind_date.slice(0, 10) >= from).length, vacate.rescinded.length);

  // 311 (lot): categories rebuilt in JS from the raw type and agency.
  const lot311 = await load("nyc311-lot-requests");
  const r311 = await rows("erm2-nwe9", `bbl='${bbl}' AND created_date>='${from}T00:00:00'`, "unique_key,agency,complaint_type,status");
  const category = r => r.complaint_type?.startsWith("Noise") ? "noise" : r.complaint_type === "HEAT/HOT WATER" ? "heat"
    : ["Water System", "Water Quality"].includes(r.complaint_type) ? "water_supply" : ["PLUMBING", "WATER LEAK"].includes(r.complaint_type) ? "plumbing"
    : r.complaint_type === "UNSANITARY CONDITION" ? "unsanitary"
    : ["Missed Collection", "Dirty Condition", "Illegal Dumping", "Sanitation Condition"].includes(r.complaint_type) ? "garbage"
    : r.complaint_type === "Rodent" ? "rodents" : r.agency === "DOB" ? "dob_requests" : r.agency === "HPD" ? "other_housing" : null;
  const expected = {};
  for (const r of new Map(r311.map(x => [x.unique_key, x])).values()) { const c = category(r); if (c) expected[c] = (expected[c] ?? 0) + 1; }
  const actual = Object.fromEntries(lot311.categories.map(c => [c.category, c.count]));
  check("nyc311-lot-requests", bin, "by category", Object.entries(expected).sort(), Object.entries(actual).sort());

  // Rodents
  const rod = await load("dohmh-rodents");
  const rr = await rows("p937-wjvj", `bin='${bin}' AND inspection_date>='${from}T00:00:00'`, "job_id,inspection_date,result,bbl");
  const rrOwn = rr.filter(r => r.bbl === bbl);
  const pairs = new Set(rrOwn.map(r => `${r.inspection_date}|${r.result}`));
  check("dohmh-rodents", bin, "records", pairs.size, rod.records);
  check("dohmh-rodents", bin, "active signs", new Set(rrOwn.filter(r => r.result?.startsWith("Failed for Rat Activity")).map(r => `${r.inspection_date}|${r.result}`)).size, rod.activeSigns);

  // Bedbugs: one filing per period.
  const bed = await load("hpd-bedbugs");
  const br = await rows("wz6d-d3jb", `bin='${bin}' AND filling_period_end_date>='${from}T00:00:00'`, "building_id,filing_period_start_date,filling_period_end_date");
  const periods = new Set(br.map(r => `${r.building_id}|${r.filing_period_start_date}|${r.filling_period_end_date}`)).size;
  check("hpd-bedbugs", bin, "filings (one per period)", periods, bed.filings?.length ?? 0);
}
const failed = results.filter(r => !r.ok).length;
console.log(JSON.stringify({ buildings: sample.length, checks: results.length, mismatches: failed }));
process.exitCode = failed ? 1 : 0;
