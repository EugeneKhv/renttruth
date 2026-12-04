import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { manifest } from "./input.mts";
import { Staging, type Candidate } from "./staging.mts";
import { snapshotFingerprint, type ImportPlan, type ImportRun } from "./import-runs.mts";

async function* readCandidates(path: string): AsyncGenerator<Candidate> {
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) yield JSON.parse(line) as Candidate;
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: "string" },
    all: { type: "boolean" },
    coverage: { type: "boolean" },
    "apply-local": { type: "boolean" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("npm run import:buildings -- --manifest <file> [--coverage] [--all] [--apply-local]");
    return;
  }
  if (!values.manifest) throw new Error("Provide --manifest <file>. Use --help for usage.");
  const inputs = await manifest(resolve(values.manifest));
  const directory = resolve(".building-import");
  await mkdir(directory, { recursive: true });
  const run = await mkdtemp(join(directory, "run-"));
  const stage = new Staging(join(run, "stage.sqlite"));
  try {
    const inputRows = await stage.load(inputs);
    const addressCoverage = values.coverage ? stage.addressCoverage() : null;
    const boroughs = values.all ? null : stage.pilotBins();
    const plan: ImportPlan = { scope: values.all ? "full" : "pilot", rulesVersion: 2,
      eligibleBins: stage.eligibleCount() };
    const path = join(run, "candidates.ndjson");
    const matched = { buildings: 0, points: 0, addresses: 0, buildingsWithAddresses: 0 };
    await pipeline(Readable.from((function* () {
      for (const candidate of stage.candidates(boroughs?.flatMap(borough => borough.bins) ?? null)) {
        matched.buildings++;
        matched.points += Number(candidate.point !== null);
        matched.addresses += candidate.addresses.length;
        matched.buildingsWithAddresses += Number(candidate.addresses.length > 0);
        yield JSON.stringify(candidate) + "\n";
      }
    })()), createWriteStream(path, { flags: "wx" }));
    const issues = stage.db.prepare("SELECT source, reason, count(*) AS count FROM issues GROUP BY source, reason ORDER BY source, reason").all();
    await pipeline(Readable.from((function* () {
      for (const row of stage.db.prepare("SELECT * FROM issues ORDER BY rowid").iterate()) {
        yield JSON.stringify({ ...row, detail: row.detail ? JSON.parse(String(row.detail)) : null }) + "\n";
      }
    })()), createWriteStream(join(run, "issues.ndjson"), { flags: "wx" }));
    const complete = boroughs ? boroughs.every(borough => borough.bins.length === 20)
      && matched.buildings === 100 : matched.buildings === plan.eligibleBins;
    const summary = {
      mode: values["apply-local"] ? "apply-local" : "dry-run",
      ...plan, snapshotFingerprint: snapshotFingerprint(inputs), inputs, inputRows, boroughs, complete, matched, addressCoverage, issues,
      applied: null as Record<string, number> | null,
      journal: null as ImportRun | null,
    };
    const report = join(run, "summary.json");
    await writeFile(report, JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
    if (!complete) throw new Error(boroughs ? "Pilot requires at least 20 eligible buildings per borough"
      : "Full import candidates do not cover every eligible BIN");
    if (!matched.buildings) throw new Error("The snapshots contain no eligible buildings");
    if (values["apply-local"]) {
      const { applyLocal } = await import("./postgres.mts");
      const result = await applyLocal(readCandidates(path), {
        retrievedAt: inputs.building.retrievedAt,
        pointRetrievedAt: inputs.points.retrievedAt,
        padRetrievedAt: inputs.pad.retrievedAt,
      }, inputs, { building: inputRows.building, points: inputRows.points, pad: inputRows.adr + inputRows.bbl }, plan);
      summary.applied = result.totals;
      summary.journal = result.run;
      await writeFile(report, JSON.stringify(summary, null, 2) + "\n");
    }
    console.log(JSON.stringify({ report, matched, addressCoverage, applied: summary.applied, journal: summary.journal }, null, 2));
  } catch (error) {
    console.error(`Run directory: ${run}`);
    throw error;
  } finally {
    stage.db.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
