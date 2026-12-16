// Picks public HPD buildings (BIN and tax lot) from the open register for a measurement run.
// Real requests to data.cityofnewyork.us, no token. Usage: node sample.mjs [out.json] [count]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const out = process.argv[2] ?? path.join(os.tmpdir(), "city-data-bench-sample.json");
const wanted = Number(process.argv[3] ?? 70);
const sample = [];
for (let i = 0; i < wanted; i += 1) {
  const url = new URL("https://data.cityofnewyork.us/resource/kj4p-ruqc.json");
  url.searchParams.set("$select", "bin,boroid,block,lot,legalclassa");
  url.searchParams.set("$order", ":id");
  url.searchParams.set("$limit", "1");
  url.searchParams.set("$offset", String(1000 + i * 1300 + (i * 37) % 500));
  const [row] = await (await fetch(url)).json();
  if (row?.bin && !row.bin.endsWith("000000") && Number(row.legalclassa || 0) > 0) {
    sample.push({ bin: row.bin, bbl: row.boroid + row.block.padStart(5, "0") + row.lot.padStart(4, "0") });
  }
}
fs.writeFileSync(out, JSON.stringify(sample));
console.log(`${sample.length} buildings written to ${out}`);
