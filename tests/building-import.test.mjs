import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { addressFields, csv, footprintFields, lotFields, manifest } from "../scripts/building-import/input.mts";
import { finishImport, setupSql } from "../scripts/building-import/postgres.mts";
import { Staging } from "../scripts/building-import/staging.mts";
import { guardSnapshots, importLockSql } from "../scripts/building-import/watermarks.mts";
import { guardRunScope, snapshotFingerprint } from "../scripts/building-import/import-runs.mts";

const retrievedAt = "2026-12-03T12:00:00.000Z";
const cli = fileURLToPath(new URL("../scripts/building-import/cli.mts", import.meta.url));

test("disk staging verifies WAL/NORMAL and SQLite removes sidecars on close", async t => {
  const folder = await mkdtemp(join(tmpdir(), "renttruth-stage-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "stage.sqlite");
  const stage = new Staging(path);
  try {
    assert.equal(stage.db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(stage.db.prepare("PRAGMA synchronous").get().synchronous, 1);
    stage.issue({ source: "test", reason: "sidecars" });
    await access(path + "-wal");
    await access(path + "-shm");
  } finally {
    stage.db.close();
  }
  assert.deepEqual(await readdir(folder), ["stage.sqlite"]);
});

function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [filename, contents] of Object.entries(files)) {
    const name = Buffer.from(filename);
    const data = Buffer.from(contents);
    const entry = Buffer.alloc(30);
    entry.writeUInt32LE(0x04034b50);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt32LE(crc32(data), 14);
    entry.writeUInt32LE(data.length, 18);
    entry.writeUInt32LE(data.length, 22);
    entry.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    entry.copy(directory, 6, 4, 30);
    directory.writeUInt32LE(offset, 42);
    local.push(entry, name, data);
    central.push(directory, name);
    offset += entry.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

const table = (columns, rows) => [columns, ...rows].map(row => row.join(",")).join("\r\n") + "\r\n";

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), "renttruth-import-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const rows = [];
  for (let borough = 5; borough >= 1; borough--) {
    for (let index = 23; index >= 1; index--) {
      rows.push([borough * 1000000 + index, borough * 100 + index,
        borough + "000010010", borough + "000017500", "2026-12-03T10:00:00"]);
    }
  }
  const points = rows.map(row => [...row, "POINT (-73.95 40.75)"]);
  rows.push([4000001, 999, "4000010010", "4000017500", ""]);
  points.find(row => row[0] === 4000004)[2] = "4000020010";
  points.find(row => row[0] === 4000005)[5] = "POINT (40.75 -73.95)";
  const adr = [
    [4, 1, 10, 4000002, "12-34", "12-34", "TEST AVENUE", "", "11101"],
    [4, 1, 10, 4000002, "12-34", "12-34", "test avenue", "", "11101"],
    [4, 1, 11, 4000003, "12-34", "12-34", "TEST AVENUE", "", "11101"],
    [4, 2, 17, 4000003, "15", "15", "OTHER STREET", "", "11101"],
    [4, 1, 10, 4000003, "18", "24", "TEST AVENUE", "", "11101"],
  ];
  const files = {
    building: ["building.csv", table(footprintFields, rows)],
    points: ["points.csv", table([...footprintFields, "the_geom"], points)],
    pad: ["pad.zip", zip({
      "bobaadr.txt": table(addressFields, adr),
      "bobabbl.txt": table(lotFields, [[4, 1, 11, 4, 1, 7500, "C"]]),
    })],
  };
  const inputs = { padVersion: "26c" };
  for (const [name, [path, contents]] of Object.entries(files)) {
    await writeFile(join(folder, path), contents);
    const datasetId = { building: "5zhs-2jue", points: "u9wf-3gbt", pad: "bc8t-ecyu" }[name];
    const release = { building: "2026-12-01T02:01:36Z", points: "2026-05-17T15:50:08Z", pad: "2026-11-02T20:30:26Z" }[name];
    const time = Date.parse(release) / 1000;
    const metadata = name === "pad" ? { id: datasetId, viewLastModified: time,
      description: "Current version: 26c", blobMimeType: "application/zip" } : { id: datasetId, rowsUpdatedAt: time };
    const metadataBefore = name + ".before.json";
    const metadataAfter = name + ".after.json";
    await writeFile(join(folder, metadataBefore), JSON.stringify(metadata));
    await writeFile(join(folder, metadataAfter), JSON.stringify(metadata));
    const url = "https://data.cityofnewyork.us" + (name === "pad"
      ? "/download/" + datasetId + "/application/zip" : "/resource/" + datasetId + ".csv");
    inputs[name] = { datasetId, url, path, sha256: createHash("sha256").update(contents).digest("hex"), retrievedAt,
      metadataBefore, metadataAfter, bytes: Buffer.byteLength(contents),
      ...(name === "pad" ? { viewLastModifiedUtc: release, expectedAdr: adr.length, expectedBbl: 1 }
        : { rowsUpdatedAtUtc: release, expectedRows: name === "building" ? rows.length : points.length }),
    };
  }
  const manifestPath = join(folder, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(inputs));
  return { folder, manifestPath };
}

test("dry-run CLI selects 20 unique buildings per borough and records source conflicts", async t => {
  const { folder, manifestPath } = await fixture(t);
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath,
    [cli, "--manifest", manifestPath, "--coverage"], { cwd: folder })).stdout);
  const first = await run();
  const summary = JSON.parse(await readFile(first.report, "utf8"));
  const secondRun = await run();
  const second = JSON.parse(await readFile(secondRun.report, "utf8"));
  assert.equal(summary.mode, "dry-run");
  assert.equal(summary.applied, null);
  assert.equal(summary.matched.buildings, 100);
  assert.deepEqual(summary.boroughs, second.boroughs);
  assert.deepEqual(summary.addressCoverage.find(row => row.borough === "4"),
    { borough: "4", buildings: 22, with_address: 2, without_address: 20 });
  assert.deepEqual(summary.boroughs.map(borough => borough.bins.length), [20, 20, 20, 20, 20]);
  assert.equal(new Set(summary.boroughs.flatMap(borough => borough.bins)).size, 100);
  assert.equal(summary.boroughs[3].bins[0], "4000002");
  for (const reason of ["conflicting_bin", "conflicting_bbl", "duplicate_address", "address_range",
    "conflicting_point_identifiers"]) {
    assert.ok(summary.issues.some(issue => issue.reason === reason), reason);
  }
  const records = (await readFile(join(first.report, "..", "candidates.ndjson"), "utf8"))
    .trimEnd().split("\n").map(line => JSON.parse(line));
  const firstQueens = records.find(row => row.bin === "4000002");
  const secondQueens = records.find(row => row.bin === "4000003");
  assert.equal(firstQueens.base, secondQueens.base);
  assert.equal(firstQueens.addresses[0].house, "12-34");
  const [firstAddress] = firstQueens.addresses;
  const [secondAddress] = secondQueens.addresses;
  assert.equal(firstAddress.house, secondAddress.house);
  assert.deepEqual(firstAddress.origins.map(({ recordNumber, endLine, padVersion }) =>
    [recordNumber, endLine, padVersion]), [[1, 2, "26c"], [2, 3, "26c"]]);
  assert.notEqual(firstAddress.origins[0].sha256, firstAddress.origins[1].sha256);
  const rawValues = [4, 1, 10, 4000002, "12-34", "12-34", "TEST AVENUE", "", "11101"];
  const canonical = addressFields.map((key, index) => [key, String(rawValues[index])]).sort(([a], [b]) => a < b ? -1 : 1);
  assert.equal(firstAddress.origins[0].sha256, createHash("sha256").update(JSON.stringify(canonical)).digest("hex"));
  const secondRows = await readFile(join(secondRun.report, "..", "candidates.ndjson"), "utf8");
  assert.equal(secondRows, await readFile(join(first.report, "..", "candidates.ndjson"), "utf8"));
  assert.equal(records.find(row => row.bin === "4000004").point, null);
  assert.equal(records.find(row => row.bin === "4000005").point, null);
});

test("an interrupted WAL staging is left untouched and a CLI retry creates a fresh run", { timeout: 15000 }, async t => {
  const { folder, manifestPath } = await fixture(t);
  const abandoned = join(folder, ".building-import", "run-abandoned");
  await mkdir(abandoned, { recursive: true });
  const path = join(abandoned, "stage.sqlite");
  const stagingUrl = new URL("../scripts/building-import/staging.mts", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { Staging } from ${JSON.stringify(stagingUrl)};
    const stage = new Staging(process.argv[1]);
    stage.issue({ source: "test", reason: "abandoned" });
    stage.db.exec("BEGIN");
    stage.issue({ source: "test", reason: "uncommitted" });
    console.log("ready");
    setInterval(() => {}, 1000);
  `, path], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(child, "exit");
  try {
    await Promise.race([
      once(child.stdout, "data"),
      exited.then(() => { throw new Error("Staging test child exited before opening a transaction"); }),
    ]);
    await access(path + "-wal");
    await access(path + "-shm");
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  const before = await readFile(path + "-wal");
  assert.throws(() => new Staging(path), { code: "EEXIST" });
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "--manifest", manifestPath], { cwd: folder });
  const result = JSON.parse(stdout);
  assert.notEqual(dirname(result.report), abandoned);
  assert.equal(result.matched.buildings, 100);
  assert.equal(result.applied, null);
  assert.deepEqual(await readFile(path + "-wal"), before);
  assert.deepEqual((await readdir(dirname(result.report))).sort(),
    ["candidates.ndjson", "issues.ndjson", "stage.sqlite", "summary.json"]);
});

test("rejects invalid headers, invalid input encoding and mismatched checksums", async t => {
  await assert.rejects(csv(Readable.from([Buffer.from("other\n1\n")]), ["bin"], () => {}), /Invalid CSV header/);
  await assert.rejects(csv(Readable.from([Buffer.from([0xff])]), ["bin"], () => {}, { ascii: true }), /Invalid CSV encoding/);
  const { manifestPath } = await fixture(t);
  const inputs = await manifest(manifestPath);
  const stage = new Staging(":memory:");
  t.after(() => stage.db.close());
  inputs.pad.sha256 = "0".repeat(64);
  await assert.rejects(stage.load(inputs), /SHA-256 mismatch/);
  assert.equal(stage.db.prepare("SELECT count(*) n FROM building").get().n, 0);
});

test("requires all expected row counts and rejects mismatched source versions", async t => {
  const { folder, manifestPath } = await fixture(t);
  const input = JSON.parse(await readFile(manifestPath, "utf8"));
  const write = async object => writeFile(manifestPath, JSON.stringify(object));
  const incomplete = structuredClone(input);
  delete incomplete.pad.expectedBbl;
  await write(incomplete);
  await assert.rejects(manifest(manifestPath), /pad.expectedBbl/);
  await write({ ...input, padVersion: "26d" });
  await assert.rejects(manifest(manifestPath), /metadata or revision mismatch: pad/);
  await write(input);
  const pointEvidence = join(folder, input.points.metadataAfter);
  const pointMeta = JSON.parse(await readFile(pointEvidence, "utf8"));
  await writeFile(pointEvidence, JSON.stringify({ ...pointMeta, rowsUpdatedAt: pointMeta.rowsUpdatedAt + 1 }));
  await assert.rejects(manifest(manifestPath), /metadata or revision mismatch: points/);
  await writeFile(pointEvidence, JSON.stringify(pointMeta));
  const valid = await manifest(manifestPath);
  assert.notEqual(valid.building.releasedAt, valid.points.releasedAt);
  assert.equal(valid.pad.revision, "26c");
});

test("checks actual data counts from each file before committing staging or opening PostgreSQL", async t => {
  const { folder, manifestPath } = await fixture(t);
  const inputs = await manifest(manifestPath);
  for (const [field, label] of Object.entries({ building: "building", points: "points", adr: "bobaadr.txt", bbl: "bobabbl.txt" })) {
    const stage = new Staging(":memory:");
    try {
      const expected = { ...inputs.expected, [field]: inputs.expected[field] + 1 };
      await assert.rejects(stage.load({ ...inputs, expected }), { message:
        `Incomplete ${label}: expected ${expected[field]} rows, read ${inputs.expected[field]}` });
      assert.equal(stage.db.prepare("SELECT count(*) n FROM building").get().n, 0);
    } finally {
      stage.db.close();
    }
  }
  const input = JSON.parse(await readFile(manifestPath, "utf8"));
  input.building.expectedRows++;
  await writeFile(manifestPath, JSON.stringify(input));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, "--manifest", manifestPath, "--apply-local"], {
    cwd: folder,
    env: { ...process.env, BUILDING_IMPORT_PG_DATABASE: "", BUILDING_IMPORT_PG_USER: "" },
  }), error => error.stderr.includes("Incomplete building:"));
});

const migrations = [
  "20261203000100_create_building_catalog.sql",
  "20261203000200_create_catalog_import_watermarks.sql",
  "20261203000300_create_catalog_import_runs.sql",
  "20261207000100_create_catalog_reader_role.sql",
  "20261207000200_create_building_address_prefix_index.sql",
  "20261207000300_create_building_address_exact_index.sql",
  "20261207000400_create_catalog_publication_controls.sql",
  "20261207000500_enforce_catalog_publication_writes.sql",
  "20261207000600_create_catalog_publication_plan_snapshots.sql",
  "20261207000700_harden_catalog_publication_recovery.sql",
];

async function addMigration(db, name) {
  await db.exec(await readFile(new URL("../supabase/migrations/" + name, import.meta.url), "utf8"));
}

async function applyFixture(db, changes, received, version, counts, plan, fail = false) {
  return db.transaction(async tx => {
    await tx.exec("SET LOCAL ROLE service_role");
    await tx.query(importLockSql);
    await guardSnapshots(tx, version, counts);
    await guardRunScope(tx, plan.scope);
    await tx.exec(setupSql);
    for (const candidate of changes) {
      await tx.query("INSERT INTO import_candidates VALUES ($1::jsonb)", [JSON.stringify({
        ...candidate, retrievedAt: received, pointRetrievedAt: received, padRetrievedAt: received,
      })]);
    }
    const result = await finishImport(tx, plan, version, counts);
    if (fail) await tx.query("SELECT 1 / 0");
    return result;
  });
}

test("migrations isolate privileges and catalog rows, watermarks and journal commit atomically", async t => {
  const { manifestPath } = await fixture(t);
  const stage = new Staging(":memory:");
  t.after(() => stage.db.close());
  const snapshots = await manifest(manifestPath);
  const inputRows = await stage.load(snapshots);
  const counts = { building: inputRows.building, points: inputRows.points, pad: inputRows.adr + inputRows.bbl };
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
  await addMigration(db, migrations[0]);
  await assert.rejects(guardSnapshots(db, snapshots, counts), /approved source-watermark migration/);
  await addMigration(db, migrations[1]);
  await addMigration(db, migrations[2]);
  for (const migration of migrations.slice(3)) await addMigration(db, migration);
  const watermarkTable = "catalog_import.source_watermarks";
  const { rows: permissions } = await db.query(`
    SELECT role, has_schema_privilege(role, 'catalog_import', 'USAGE') AS usage,
      has_schema_privilege(role, 'catalog_import', 'CREATE') AS create_schema_objects,
      has_table_privilege(role, '${watermarkTable}', 'SELECT') AS read,
      has_table_privilege(role, '${watermarkTable}', 'INSERT') AS insert,
      has_table_privilege(role, '${watermarkTable}', 'UPDATE') AS update,
      has_table_privilege(role, '${watermarkTable}', 'DELETE, TRUNCATE, REFERENCES, TRIGGER') AS extra,
      has_table_privilege(role, 'catalog_import.import_runs', 'SELECT') AS journal_read,
      has_table_privilege(role, 'catalog_import.import_runs', 'INSERT') AS journal_insert,
      has_table_privilege(role, 'catalog_import.import_runs', 'UPDATE, DELETE, TRUNCATE') AS journal_mutate
    FROM unnest(ARRAY['anon','authenticated','service_role']) AS role
  `);
  for (const permission of permissions) {
    const importer = permission.role === "service_role";
    assert.deepEqual(permission, { role: permission.role, usage: importer, create_schema_objects: false,
      read: importer, insert: importer, update: importer, extra: false,
      journal_read: importer, journal_insert: importer, journal_mutate: false });
  }
  for (const role of ["anon", "authenticated"]) {
    for (const sql of [`SELECT * FROM ${watermarkTable}`, `UPDATE ${watermarkTable} SET record_count = 1`,
      "SELECT * FROM catalog_import.import_runs", "INSERT INTO catalog_import.import_runs DEFAULT VALUES"]) {
      await assert.rejects(db.transaction(async tx => {
        await tx.exec(`SET LOCAL ROLE ${role}`);
        await tx.exec(sql);
      }), { code: "42501" });
    }
  }
  const candidates = [...stage.candidates(["4000002", "4000003"])];
  const plan = { scope: "full", eligibleBins: 2, rulesVersion: 3 };
  async function apply(changes, received, version = snapshots, { fail = false, sourceCounts = counts } = {}) {
    return applyFixture(db, changes, received, version, sourceCounts, plan, fail);
  }
  await assert.rejects(apply(candidates.slice(0, 1), retrievedAt), /Incomplete full import/);
  assert.equal((await db.query("SELECT count(*)::int n FROM catalog_import.import_runs")).rows[0].n, 0);
  const first = await apply(candidates, retrievedAt);
  assert.equal(first.totals.insertedBuildings, 2);
  assert.equal(first.totals.assignedPrimaryAddresses, 2);
  assert.equal(first.run.snapshot_sha256, snapshotFingerprint(snapshots));
  assert.deepEqual([first.run.eligible_bins, first.run.processed_bins, first.run.inserted_buildings,
    first.run.updated_buildings, first.run.unchanged_buildings], [2, 2, 2, 0, 0]);
  assert.deepEqual((await db.query(`
    SELECT verified_address_count, jsonb_array_length(expected_addresses) AS expected_addresses
    FROM catalog_import.building_publication_evidence
    WHERE bin = '4000002'
  `)).rows, [{ verified_address_count: 1, expected_addresses: 1 }]);
  assert.ok(first.run.committed_at >= first.run.started_at);
  const saved = (await db.query("SELECT * FROM buildings ORDER BY id")).rows;
  const readWatermarks = async () => (await db.query(`SELECT * FROM ${watermarkTable} ORDER BY dataset_id`)).rows;
  const initialWatermarks = await readWatermarks();
  assert.equal(initialWatermarks.length, 3);
  for (const [name, count] of Object.entries(counts)) {
    const watermark = initialWatermarks.find(row => row.dataset_id === snapshots[name].datasetId);
    assert.equal(watermark.revision, snapshots[name].revision);
    assert.equal(watermark.released_at.toISOString(), snapshots[name].releasedAt);
    assert.equal(watermark.sha256, snapshots[name].sha256);
    assert.equal(Number(watermark.record_count), count);
    assert.ok(Number.isFinite(+watermark.applied_at));
  }
  assert.ok(saved.every(row => row.published_at === null));
  const replay = await apply(candidates, "2026-12-04T12:00:00Z");
  assert.deepEqual(Object.values(replay.totals), [0, 0, 0, 0, 0]);
  assert.notEqual(replay.run.id, first.run.id);
  assert.deepEqual([replay.run.inserted_buildings, replay.run.updated_buildings, replay.run.unchanged_buildings], [0, 0, 2]);
  assert.deepEqual((await db.query("SELECT * FROM buildings ORDER BY id")).rows, saved);
  assert.deepEqual(await readWatermarks(), initialWatermarks);
  const old = structuredClone(snapshots);
  old.points.releasedAt = old.points.revision = "2026-04-01T00:00:00.000Z";
  await assert.rejects(apply([], retrievedAt, old), /Stale points snapshot/);
  const olderPad = structuredClone(snapshots);
  olderPad.pad.revision = "26b";
  olderPad.pad.releasedAt = "2026-12-03T00:00:00.000Z";
  await assert.rejects(apply([], retrievedAt, olderPad), /Stale pad snapshot/);
  const divergent = structuredClone(snapshots);
  divergent.building.sha256 = "0".repeat(64);
  await assert.rejects(apply([], retrievedAt, divergent), /Conflicting SHA-256/);
  await assert.rejects(apply([], retrievedAt, snapshots, { sourceCounts: { ...counts, pad: counts.pad + 1 } }),
    /Conflicting record count/);
  const updated = structuredClone(candidates);
  updated[0].point.lon = -74;
  updated[0].addresses[0].zip = "11102";
  const changes = await apply(updated, retrievedAt);
  assert.equal(changes.totals.updatedLocations, 1);
  assert.equal(changes.totals.changedAddresses, 1);
  assert.equal(changes.run.updated_buildings, 1);
  assert.deepEqual((await db.query("SELECT id FROM buildings ORDER BY id")).rows, saved.map(({ id }) => ({ id })));
  await assert.rejects(apply([{ ...updated[0], bin: "invalid" }, updated[1]], retrievedAt), /building_identifiers_value_check/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM buildings")).rows[0].n, 2);
  const newer = structuredClone(snapshots);
  newer.points.releasedAt = newer.points.revision = "2026-05-18T00:00:00.000Z";
  newer.points.sha256 = "1".repeat(64);
  const newerCandidates = structuredClone(updated);
  newerCandidates[0].point.lon = -74.01;
  const beforeFailure = (await db.query("SELECT * FROM buildings ORDER BY id")).rows;
  const beforeRuns = (await db.query("SELECT * FROM catalog_import.import_runs ORDER BY id")).rows;
  await assert.rejects(apply(newerCandidates, retrievedAt, newer, { fail: true }), { code: "22012" });
  assert.deepEqual(await readWatermarks(), initialWatermarks);
  assert.deepEqual((await db.query("SELECT * FROM buildings ORDER BY id")).rows, beforeFailure);
  assert.deepEqual((await db.query("SELECT * FROM catalog_import.import_runs ORDER BY id")).rows, beforeRuns);

  const advanced = await apply(newerCandidates, retrievedAt, newer);
  assert.equal(advanced.totals.updatedLocations, 1);
  const currentWatermarks = await readWatermarks();
  assert.deepEqual(currentWatermarks.filter(row => row.dataset_id !== newer.points.datasetId),
    initialWatermarks.filter(row => row.dataset_id !== newer.points.datasetId));
  const newPointWatermark = currentWatermarks.find(row => row.dataset_id === newer.points.datasetId);
  assert.equal(newPointWatermark.revision, newer.points.revision);
  assert.equal(newPointWatermark.sha256, newer.points.sha256);
  assert.ok(newPointWatermark.applied_at >= initialWatermarks.find(row => row.dataset_id === newer.points.datasetId).applied_at);
  await assert.rejects(apply([], retrievedAt), /Stale points snapshot/);
  await db.exec("TRUNCATE catalog_import.source_watermarks");
  await assert.rejects(apply([], retrievedAt), /Existing catalog has no source watermark/);
});

test("a newer pilot stays isolated from full imports and the same snapshot can be applied in either scope", async t => {
  const { manifestPath } = await fixture(t);
  const stage = new Staging(":memory:");
  const pilotDb = new PGlite();
  const fullDb = new PGlite();
  t.after(async () => { stage.db.close(); await pilotDb.close(); await fullDb.close(); });
  const snapshots = await manifest(manifestPath);
  const inputRows = await stage.load(snapshots);
  const counts = { building: inputRows.building, points: inputRows.points, pad: inputRows.adr + inputRows.bbl };
  for (const db of [pilotDb, fullDb]) {
    await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
    for (const name of migrations) await addMigration(db, name);
  }
  const all = [...stage.candidates(null)];
  const pilot = [...stage.candidates(stage.pilotBins().flatMap(({ bins }) => bins))];
  const fullPlan = { scope: "full", eligibleBins: stage.eligibleCount(), rulesVersion: 3 };
  const pilotPlan = { ...fullPlan, scope: "pilot" };
  const newer = structuredClone(snapshots);
  newer.points.releasedAt = newer.points.revision = "2026-05-18T00:00:00.000Z";
  newer.points.sha256 = "1".repeat(64);

  const first = await applyFixture(pilotDb, pilot, retrievedAt, newer, counts, pilotPlan);
  const repeat = await applyFixture(pilotDb, pilot, retrievedAt, newer, counts, pilotPlan);
  assert.equal(first.run.inserted_buildings, 100);
  assert.equal(repeat.run.unchanged_buildings, 100);
  assert.notEqual(first.run.id, repeat.run.id);
  await assert.rejects(applyFixture(pilotDb, all, retrievedAt, newer, counts, fullPlan), /separate databases/);
  await assert.rejects(pilotDb.query(`
    INSERT INTO catalog_import.import_runs (scope, snapshot_sha256, rules_version, eligible_bins,
      processed_bins, inserted_buildings, updated_buildings, unchanged_buildings)
    SELECT 'full', snapshot_sha256, rules_version, eligible_bins, processed_bins, inserted_buildings,
      updated_buildings, unchanged_buildings FROM catalog_import.import_runs WHERE id=$1
  `, [first.run.id]), /import_runs_scope_completeness/);
  assert.equal((await pilotDb.query("SELECT count(*)::int n FROM catalog_import.import_runs")).rows[0].n, 2);

  // The pilot's newer watermark is confined to its own database.
  const full = await applyFixture(fullDb, all, retrievedAt, snapshots, counts, fullPlan);
  assert.equal(full.run.processed_bins, fullPlan.eligibleBins);
  const updated = await applyFixture(fullDb, all, retrievedAt, newer, counts, fullPlan);
  assert.equal(updated.run.snapshot_sha256, first.run.snapshot_sha256);
  assert.notEqual(updated.run.scope, first.run.scope);
  await assert.rejects(applyFixture(fullDb, pilot, retrievedAt, newer, counts, pilotPlan), /separate databases/);
});
