import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { executeCatalogAddressAutocomplete } from "../src/lib/server/catalog-address-autocomplete-core.ts";
import { executeCatalogBuildingSearch } from "../src/lib/server/catalog-search-core.ts";
import { executeCatalogBuildingProfile } from "../src/lib/server/catalog-profile-core.ts";
import {
  applyPlan, createPlan, isSupportedPostgresVersion, legacyEligibility, publicationCandidatesSql,
} from "../scripts/catalog-publication/publication.mts";
import { importLockSql } from "../scripts/building-import/watermarks.mts";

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
const buildingId = "00000000-0000-0000-0000-000000000001";

async function setup() {
  const db = new PGlite();
  try {
    await seedDatabase(sql => db.exec(sql));
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function seedDatabase(exec) {
  await exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
  for (const migration of migrations) {
    await exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  }
  await exec(`
    INSERT INTO public.buildings
      (id, source_name, source_record_id, retrieved_at)
    VALUES
      ('${buildingId}', 'NYC BUILDING (5zhs-2jue)', 'DOITT-001', now()),
      ('00000000-0000-0000-0000-000000000002', 'NYC BUILDING (5zhs-2jue)', 'DOITT-002', now());

    INSERT INTO public.building_identifiers
      (building_id, identifier_type, identifier_value, source_name, source_record_id, retrieved_at, verified_at)
    VALUES
      ('${buildingId}', 'bin', '1000001', 'NYC BUILDING (5zhs-2jue)', 'DOITT-001', now(), now()),
      ('00000000-0000-0000-0000-000000000002', 'bin', '1000002', 'NYC BUILDING (5zhs-2jue)', 'DOITT-002', now(), now());

    INSERT INTO public.building_addresses
      (building_id, borough_code, house_number, street_name, postal_code, is_primary,
       source_name, retrieved_at)
    VALUES
      ('${buildingId}', 1, '12', 'Main Street', '10001', false, 'NYC PAD (bc8t-ecyu)', now());

    INSERT INTO catalog_import.import_runs
      (id, scope, snapshot_sha256, rules_version, eligible_bins, processed_bins,
       inserted_buildings, updated_buildings, unchanged_buildings)
    VALUES
      ('00000000-0000-0000-0000-000000000010', 'full', repeat('a', 64), 3, 2, 2, 2, 0, 0);

    INSERT INTO catalog_import.building_publication_evidence
      (building_id, bin, import_run_id, rules_version, snapshot_sha256,
       expected_addresses, expected_identifiers, issues, verified_address_count)
    SELECT building.id, '1000001', '00000000-0000-0000-0000-000000000010', 3, repeat('a', 64),
      jsonb_build_array(jsonb_build_object(
        'boroughCode', address.borough_code, 'houseNumber', address.house_number,
        'streetName', address.street_name, 'postalCode', address.postal_code,
        'sourceName', address.source_name, 'sourceRecordId', address.source_record_id,
        'sourceUpdatedAt', address.source_updated_at
      )),
      jsonb_build_array(jsonb_build_object(
        'identifierType', identifier.identifier_type, 'identifierValue', identifier.identifier_value,
        'sourceName', identifier.source_name, 'sourceRecordId', identifier.source_record_id,
        'sourceUpdatedAt', identifier.source_updated_at
      )),
      '[]'::jsonb, 1
    FROM public.buildings building
    JOIN public.building_addresses address ON address.building_id = building.id
    JOIN public.building_identifiers identifier
      ON identifier.building_id = building.id AND identifier.identifier_type = 'bin'
    WHERE building.id = '${buildingId}';
  `);
}

async function newPlan(db, action = "publish", compensation, limit = 100, outputs) {
  const { rows: [identity] } = await db.query("SELECT current_database() AS database");
  return createPlan(db, action, identity.database, limit, compensation, outputs);
}

function confirmation(plan) {
  return { targetDatabase: plan.targetDatabase, count: plan.count, sha256: plan.sha256 };
}

async function assertCatalogLookup(db, visible) {
  await db.query("SET ROLE renttruth_catalog_reader");
  const search = await executeCatalogBuildingSearch(
    { kind: "bin", bin: "1000001" },
    (sql, parameters) => db.query(sql, parameters),
  );
  const autocomplete = await executeCatalogAddressAutocomplete(
    { query: "12 Mai" },
    (sql, parameters) => db.query(sql, parameters),
  );
  const profile = await executeCatalogBuildingProfile(
    "1000001",
    (sql, parameters) => db.query(sql, parameters),
  );
  await db.query("RESET ROLE");

  if (visible) {
    assert.equal(search.kind, "matches");
    assert.equal(autocomplete.kind, "matches");
    assert.equal(profile?.kind, "building");
  } else {
    assert.deepEqual(search, { kind: "empty", matches: [] });
    assert.deepEqual(autocomplete, { kind: "empty", matches: [] });
    assert.equal(profile, null);
  }
}

test("publication CLI accepts stable PostgreSQL 18.6+ and rejects older, pre-release and 19 servers", () => {
  for (const accepted of [180006, 180007, 180015, "180007"]) assert.equal(isSupportedPostgresVersion(accepted), true, String(accepted));
  for (const rejected of [180000, 180005, 170012, 190000, 190001, 200000, "18.7", "18007", "", null, undefined, 180007.5, Number.NaN]) {
    assert.equal(isSupportedPostgresVersion(rejected), false, String(rejected));
  }
});

test("publication plan is dry-run, deterministic, and rejects stale related-row changes", async t => {
  const db = await setup();
  t.after(() => db.close());

  await db.exec("SET ROLE renttruth_catalog_publisher");
  await assert.rejects(db.query(
    "UPDATE public.buildings SET published_at = now() WHERE id = $1",
    [buildingId],
  ), { code: "42501" });
  await db.exec("RESET ROLE");

  const plan = await newPlan(db);
  const repeated = await newPlan(db);
  assert.equal(plan.count, 1);
  assert.equal(plan.candidates[0].bin, "1000001");
  assert.equal(plan.sha256, repeated.sha256);
  assert.equal(plan.excludedCount, 1);
  assert.equal(plan.exclusionReasons.no_address, 1);
  const legacyRows = (await db.query(publicationCandidatesSql, [
    null, 5000, [buildingId, "00000000-0000-0000-0000-000000000002"],
  ])).rows;
  const snapshotRows = (await db.query(`
    SELECT building_id::text, bin, eligible, exclusion_reasons
    FROM catalog_import.publication_plan_rows
    WHERE plan_id = $1 ORDER BY ordinal
  `, [plan.planId])).rows;
  assert.deepEqual(snapshotRows, legacyRows
    .map(row => ({
      building_id: row.building_id,
      bin: row.bin,
      eligible: legacyEligibility(row, plan.importRunId, plan.importSnapshotSha256).length === 0,
      exclusion_reasons: legacyEligibility(row, plan.importRunId, plan.importSnapshotSha256),
    }))
    .sort((left, right) => (left.bin ?? "").localeCompare(right.bin ?? "") ||
      left.building_id.localeCompare(right.building_id)));
  assert.deepEqual((await db.query("SELECT count(*)::int AS count FROM catalog_import.publication_events")).rows, [
    { count: 0 },
  ]);
  assert.equal((await db.query("SELECT published_at FROM public.buildings WHERE id = $1", [buildingId])).rows[0].published_at, null);

  await assert.rejects(applyPlan(db, plan, { ...confirmation(plan), count: 2 }), /confirmation/i);
  await assert.rejects(applyPlan(db, plan, { ...confirmation(plan), targetDatabase: "other_database" }), /confirmation/i);
  await assert.rejects(applyPlan(db, plan, { ...confirmation(plan), sha256: "f".repeat(64) }), /confirmation/i);
  await db.exec("SET ROLE renttruth_catalog_publisher");
  await assert.rejects(db.query(
    "UPDATE catalog_import.publication_plan_rows SET eligible = false WHERE plan_id = $1",
    [plan.planId],
  ), { code: "42501" });
  await assert.rejects(db.query(`
    SELECT catalog_import.apply_publication_plan_batch(
      $1::uuid, 0, '00000000-0000-0000-0000-000000000099'::uuid,
      $2::text, 0, $3::text, '[]'::jsonb
    )
  `, [plan.planId, plan.targetDatabase, plan.sha256]), /confirmation/i);
  await db.exec("RESET ROLE");
  assert.deepEqual((await db.query(
    "SELECT count(*)::int AS count FROM catalog_import.publication_events",
  )).rows, [{ count: 0 }]);
  await db.query("UPDATE public.building_addresses SET house_number = '13' WHERE building_id = $1", [buildingId]);
  await assert.rejects(applyPlan(db, plan, confirmation(plan)), /stale/i);
  assert.equal((await db.query(
    "SELECT status FROM catalog_import.read_publication_plan($1)", [plan.planId],
  )).rows[0].status, "stale");
  assert.equal((await db.query("SELECT published_at FROM public.buildings WHERE id = $1", [buildingId])).rows[0].published_at, null);

  const events = await db.query(`
    SELECT event_type, count(*)::int AS count FROM catalog_import.publication_events GROUP BY event_type ORDER BY event_type
  `);
  assert.deepEqual(events.rows, [{ event_type: "failed", count: 1 }]);
});

test("set-based reasons match the legacy classifier, including every blocking evidence issue", async t => {
  const db = await setup();
  t.after(() => db.close());
  const { rows: [run] } = await db.query(`
    SELECT id::text, snapshot_sha256 FROM catalog_import.import_runs
    WHERE scope = 'full' ORDER BY committed_at DESC, id DESC LIMIT 1
  `);
  const blocking = [
    "conflicting_bin", "duplicate_doitt_id", "invalid_bin", "invalid_doitt_id",
    "invalid_bbl", "conflicting_bbl", "conflicting_zip", "conflicting_borough",
    "matched_by_bin_only", "conflicting_point_records", "point_bin_mismatch",
    "conflicting_point_identifiers", "conflicting_bin",
  ];
  await db.query(`
    UPDATE catalog_import.building_publication_evidence
    SET issues = $2::jsonb
    WHERE building_id = $1
  `, [buildingId, JSON.stringify([
    ...blocking.map(reason => ({ reason })),
    { reason: "non_blocking_fixture" },
    {},
  ])]);
  const plan = await newPlan(db);
  const legacyRow = (await db.query(publicationCandidatesSql, [
    null, 5000, [buildingId],
  ])).rows[0];
  const actual = (await db.query(`
    SELECT eligible, exclusion_reasons FROM catalog_import.publication_plan_rows
    WHERE plan_id = $1 AND building_id = $2
  `, [plan.planId, buildingId])).rows[0];
  const expectedReasons = legacyEligibility(legacyRow, run.id, run.snapshot_sha256);
  assert.deepEqual(actual.exclusion_reasons, expectedReasons);
  assert.equal(actual.eligible, false);
  assert.ok(expectedReasons.includes("import_issue:conflicting_point_records"));
  assert.equal(expectedReasons.filter(reason => reason === "import_issue:conflicting_bin").length, 1);
});

test("snapshot sidecars stream all candidates and exclusions with reproducible checksums", async t => {
  const db = await setup();
  t.after(() => db.close());
  const directory = await mkdtemp(join(tmpdir(), "renttruth-publication-plan-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const candidatePath = join(directory, "candidates.ndjson");
  const excludedPath = join(directory, "excluded.ndjson");
  const plan = await newPlan(db, "publish", undefined, 1, {
    candidates: candidatePath,
    excluded: excludedPath,
  });
  const candidateData = await readFile(candidatePath);
  const excludedData = await readFile(excludedPath);
  assert.equal(createHash("sha256").update(candidateData).digest("hex"), plan.candidateListSha256);
  assert.equal(createHash("sha256").update(excludedData).digest("hex"), plan.excludedListSha256);
  assert.equal(candidateData.toString("utf8").trim().split(/\r?\n/).length, plan.candidateCount);
  const excluded = excludedData.toString("utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(excluded.length, plan.excludedCount);
  assert.ok(excluded.some(row => row.bin === "1000002" && row.reasons.includes("no_address")));
});

test("evidence changes stale a plan even when the candidate UUID set is unchanged", async t => {
  const db = await setup();
  t.after(() => db.close());
  const plan = await newPlan(db);
  const before = (await db.query(`
    SELECT building_id::text FROM catalog_import.publication_plan_rows
    WHERE plan_id = $1 AND eligible ORDER BY candidate_ordinal
  `, [plan.planId])).rows;
  await db.query(`
    UPDATE catalog_import.building_publication_evidence
    SET issues = '[{"reason":"non_blocking_fixture"}]'::jsonb
    WHERE building_id = $1
  `, [buildingId]);
  const after = (await db.query(`
    SELECT building_id::text FROM catalog_import.publication_plan_rows
    WHERE plan_id = $1 AND eligible ORDER BY candidate_ordinal
  `, [plan.planId])).rows;
  assert.deepEqual(after, before);
  await assert.rejects(applyPlan(db, plan, confirmation(plan)), /stale/i);
  assert.equal((await db.query(
    "SELECT published_at FROM public.buildings WHERE id = $1",
    [buildingId],
  )).rows[0].published_at, null);
});

test("another publication invalidates a concurrently generated plan", async t => {
  const db = await setup();
  t.after(() => db.close());
  const first = await newPlan(db);
  const competing = await newPlan(db);
  await applyPlan(db, first, confirmation(first));
  await assert.rejects(applyPlan(db, competing, confirmation(competing)), /stale/i);
  assert.equal((await db.query(
    "SELECT count(*)::int AS count FROM catalog_import.publication_events WHERE event_type = 'applied'",
  )).rows[0].count, 1);
});

test("candidate pagination stays deterministic across a page boundary and defers the remainder", async t => {
  const db = await setup();
  t.after(() => db.close());
  await db.exec(`
    INSERT INTO public.buildings (id, source_name, source_record_id, retrieved_at)
    SELECT ('00000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid,
      'NYC BUILDING (5zhs-2jue)', 'PAGE-' || n, now()
    FROM generate_series(1, 501) n;

    INSERT INTO public.building_identifiers
      (building_id, identifier_type, identifier_value, source_name, source_record_id, retrieved_at, verified_at)
    SELECT ('00000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid,
      'bin', '1' || '0' || lpad((1000 + n)::text, 5, '0'),
      'NYC BUILDING (5zhs-2jue)', 'PAGE-' || n, now(), now()
    FROM generate_series(1, 501) n;

    INSERT INTO public.building_addresses
      (building_id, borough_code, house_number, street_name, postal_code, is_primary,
       source_name, retrieved_at)
    SELECT ('00000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid,
      1, n::text, 'Paged Street', '10001', false, 'NYC PAD (bc8t-ecyu)', now()
    FROM generate_series(1, 501) n;

    INSERT INTO catalog_import.import_runs
      (scope, snapshot_sha256, rules_version, eligible_bins, processed_bins,
       inserted_buildings, updated_buildings, unchanged_buildings)
    VALUES ('full', repeat('c', 64), 3, 501, 501, 501, 0, 0);

    INSERT INTO catalog_import.building_publication_evidence
      (building_id, bin, import_run_id, rules_version, snapshot_sha256,
       expected_addresses, expected_identifiers, issues, verified_address_count)
    SELECT building.id, bin.identifier_value, run.id, 3, run.snapshot_sha256,
      jsonb_build_array(jsonb_build_object(
        'boroughCode', address.borough_code, 'houseNumber', address.house_number,
        'streetName', address.street_name, 'postalCode', address.postal_code,
        'sourceName', address.source_name, 'sourceRecordId', address.source_record_id,
        'sourceUpdatedAt', address.source_updated_at
      )),
      jsonb_build_array(jsonb_build_object(
        'identifierType', bin.identifier_type, 'identifierValue', bin.identifier_value,
        'sourceName', bin.source_name, 'sourceRecordId', bin.source_record_id,
        'sourceUpdatedAt', bin.source_updated_at
      )),
      '[]'::jsonb, 1
    FROM public.buildings building
    JOIN public.building_addresses address ON address.building_id = building.id
    JOIN public.building_identifiers bin
      ON bin.building_id = building.id AND bin.identifier_type = 'bin'
    CROSS JOIN catalog_import.import_runs run
    WHERE building.source_record_id LIKE 'PAGE-%'
      AND run.snapshot_sha256 = repeat('c', 64);
  `);

  const plan = await newPlan(db, "publish", undefined, 500);
  assert.equal(plan.count, 500);
  assert.equal(plan.deferred, 1);
  assert.equal(plan.candidates[0].bin, "1001001");
  assert.equal(plan.candidates[499].bin, "1001500");
  const firstOperation = await applyPlan(db, plan, confirmation(plan));
  assert.ok(firstOperation);
  const lastOperation = await applyPlan(
    db,
    plan,
    { ...confirmation(plan), count: 1 },
    undefined,
    1,
  );
  assert.ok(lastOperation);
  assert.equal(await applyPlan(db, plan, confirmation(plan)), firstOperation);
  const { rows: [stored] } = await db.query(
    "SELECT status, next_batch FROM catalog_import.read_publication_plan($1)",
    [plan.planId],
  );
  assert.deepEqual(stored, { status: "applied", next_batch: 2 });
});

test("publish and unpublish are transactional, repeat-safe, and expose only approved fields", async t => {
  const db = await setup();
  t.after(() => db.close());

  const publish = await newPlan(db);
  const operationId = await applyPlan(db, publish, confirmation(publish));
  assert.ok(operationId);
  assert.ok((await db.query("SELECT published_at FROM public.buildings WHERE id = $1", [buildingId])).rows[0].published_at);
  await assertCatalogLookup(db, true);
  assert.equal(await applyPlan(db, publish, confirmation(publish)), operationId);

  await db.exec("SET ROLE anon");
  const publicRows = await db.query("SELECT to_jsonb(profile) AS profile FROM public.catalog_public_building_profiles profile");
  assert.equal(publicRows.rows.length, 1);
  assert.deepEqual(Object.keys(publicRows.rows[0].profile).sort(), [
    "addresses", "base_bbl", "bin", "latitude", "longitude", "mappluto_bbl", "primary_address", "sources",
  ]);
  assert.equal(publicRows.rows[0].profile.primary_address, null);
  assert.equal(publicRows.rows[0].profile.addresses.length, 1);
  const publicJson = JSON.stringify(publicRows.rows[0].profile);
  for (const privateField of ["building_id", "sourceRecordId", "retrievedAt", "provenance", "isPrimary"]) {
    assert.equal(publicJson.includes(privateField), false);
  }
  await db.exec("RESET ROLE");

  await db.query(`
    INSERT INTO catalog_import.import_runs
      (scope, snapshot_sha256, rules_version, eligible_bins, processed_bins,
       inserted_buildings, updated_buildings, unchanged_buildings)
    VALUES ('full', repeat('b', 64), 3, 2, 2, 0, 0, 2)
  `);
  await db.exec("SET ROLE renttruth_catalog_reader");
  assert.equal((await db.query("SELECT count(*)::int AS count FROM public.buildings")).rows[0].count, 0);
  await db.exec("RESET ROLE; SET ROLE anon");
  assert.equal((await db.query("SELECT count(*)::int AS count FROM public.catalog_public_building_profiles")).rows[0].count, 0);
  await db.exec("RESET ROLE");
  await assertCatalogLookup(db, false);

  const unpublish = await newPlan(db, "unpublish");
  assert.equal(unpublish.count, 1);
  await applyPlan(db, unpublish, confirmation(unpublish));
  assert.equal((await db.query("SELECT published_at FROM public.buildings WHERE id = $1", [buildingId])).rows[0].published_at, null);
  await assertCatalogLookup(db, false);
  await db.exec("SET ROLE anon");
  assert.equal((await db.query("SELECT count(*)::int AS count FROM public.catalog_public_building_profiles")).rows[0].count, 0);
});

test("failed writes roll back catalog and detail journal while retaining failure audit", async t => {
  const db = await setup();
  t.after(() => db.close());
  const plan = await newPlan(db);
  await db.exec(`
    CREATE FUNCTION public.reject_test_publication()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic publication failure'; END;
    $$;
    CREATE TRIGGER reject_test_publication
      BEFORE UPDATE OF published_at ON public.buildings
      FOR EACH ROW EXECUTE FUNCTION public.reject_test_publication();
  `);

  await assert.rejects(applyPlan(db, plan, confirmation(plan)), /synthetic publication failure/);
  assert.equal((await db.query("SELECT published_at FROM public.buildings WHERE id = $1", [buildingId])).rows[0].published_at, null);
  assert.equal((await db.query("SELECT count(*)::int AS count FROM catalog_import.publication_event_buildings")).rows[0].count, 0);
  assert.deepEqual((await db.query(`
    SELECT event_type FROM catalog_import.publication_events ORDER BY happened_at, event_type
  `)).rows.map(row => row.event_type), ["failed"]);
});

test("compensation unpublishes only its original publication state and preserves later catalog edits", async t => {
  const db = await setup();
  t.after(() => db.close());
  const publish = await newPlan(db);
  const operationId = await applyPlan(db, publish, confirmation(publish));

  await db.query("UPDATE public.building_addresses SET house_number = '14' WHERE building_id = $1", [buildingId]);
  const compensation = await newPlan(db, "unpublish", operationId);
  assert.equal(compensation.count, 1);
  assert.equal(compensation.compensatesOperationId, operationId);
  await applyPlan(db, compensation, confirmation(compensation));

  assert.equal((await db.query("SELECT published_at FROM public.buildings WHERE id = $1", [buildingId])).rows[0].published_at, null);
  assert.equal((await db.query("SELECT house_number FROM public.building_addresses WHERE building_id = $1", [buildingId])).rows[0].house_number, "14");
});

function loseCommitResponse(db) {
  return {
    async query(sql, parameters) {
      const result = await db.query(sql, parameters);
      if (sql === "COMMIT") throw new Error("simulated lost COMMIT response");
      return result;
    },
  };
}

test("output collisions preserve all existing files and roll back the snapshot", async t => {
  const db = await setup();
  t.after(() => db.close());
  const directory = await mkdtemp(join(tmpdir(), "renttruth-output-collision-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outputs = {
    plan: join(directory, "plan.json"),
    candidates: join(directory, "candidates.ndjson"),
    excluded: join(directory, "excluded.ndjson"),
  };
  for (const existing of Object.values(outputs)) {
    await writeFile(existing, "keep me", { flag: "wx" });
    await assert.rejects(newPlan(db, "publish", undefined, 100, outputs), { code: "EEXIST" });
    assert.equal(await readFile(existing, "utf8"), "keep me");
    assert.equal((await readdir(directory)).length, 1);
    await rm(existing);
  }
  assert.equal((await db.query("SELECT count(*)::int AS count FROM catalog_import.publication_plans")).rows[0].count, 0);
});

test("a lost plan COMMIT response leaves a complete file set that identifies the stored snapshot", async t => {
  const db = await setup();
  t.after(() => db.close());
  const directory = await mkdtemp(join(tmpdir(), "renttruth-plan-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outputs = {
    plan: join(directory, "plan.json"),
    candidates: join(directory, "candidates.ndjson"),
    excluded: join(directory, "excluded.ndjson"),
  };
  await assert.rejects(newPlan(loseCommitResponse(db), "publish", undefined, 100, outputs), /--status/);
  const plan = JSON.parse(await readFile(outputs.plan, "utf8"));
  const { rows: [snapshot] } = await db.query(
    "SELECT status, checksum FROM catalog_import.read_publication_plan($1)", [plan.planId],
  );
  assert.deepEqual(snapshot, { status: "ready", checksum: plan.sha256 });
  for (const [path, hash] of [[outputs.candidates, plan.candidateListSha256], [outputs.excluded, plan.excludedListSha256]]) {
    assert.equal(createHash("sha256").update(await readFile(path)).digest("hex"), hash);
  }
});

test("expired snapshots release rows but retain receipts, audit, and compensation", async t => {
  const db = await setup();
  t.after(() => db.close());
  const applied = await newPlan(db);
  const operation = await applyPlan(db, applied, confirmation(applied));
  const pending = await newPlan(db, "unpublish");
  const active = await newPlan(db, "unpublish");
  await db.query(`UPDATE catalog_import.publication_plans
    SET expires_at = clock_timestamp() - interval '1 minute' WHERE plan_id IN ($1, $2)`, [applied.planId, pending.planId]);
  for (let i = 0; i < 2; i++) {
    const { rows: [cleanup] } = await db.query("SELECT * FROM catalog_import.clean_expired_publication_snapshot()");
    assert.equal(cleanup.complete, true);
    assert.ok(Number(cleanup.removed_rows) > 0);
  }
  assert.equal((await db.query("SELECT * FROM catalog_import.clean_expired_publication_snapshot()")).rows.length, 0);
  assert.deepEqual((await db.query(
    "SELECT status FROM catalog_import.publication_plans WHERE plan_id IN ($1, $2, $3) ORDER BY status",
    [applied.planId, pending.planId, active.planId],
  )).rows.map(row => row.status), ["applied", "expired", "ready"]);
  assert.equal(await applyPlan(db, applied, confirmation(applied)), operation);
  await assert.rejects(applyPlan(db, pending, confirmation(pending)), /stale|sequence/i);
  const compensation = await newPlan(db, "unpublish", operation);
  await applyPlan(db, compensation, confirmation(compensation));
  await assertCatalogLookup(db, false);
});

const publicationIntegrationUrl = process.env.RENTTRUTH_TEST_PUBLICATION_DATABASE_URL;
test("PostgreSQL 18.6 publication enforces operator permissions and recovers concurrent batches", {
  skip: publicationIntegrationUrl ? false : "Requires a separate disposable loopback PostgreSQL cluster",
}, async t => {
  const url = new URL(publicationIntegrationUrl);
  const dbName = decodeURIComponent(url.pathname.slice(1));
  assert.ok(["127.0.0.1", "[::1]"].includes(url.hostname));
  assert.match(dbName, /^renttruth_test_[a-f0-9]{8,32}$/);
  assert.equal(url.search, "");
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  t.after(() => admin.end());
  assert.ok(isSupportedPostgresVersion((await admin.query("SHOW server_version_num")).rows[0].server_version_num));
  const cluster = resolve((await admin.query("SHOW data_directory")).rows[0].data_directory);
  const fromTemp = relative(resolve(tmpdir()), cluster);
  assert.match(fromTemp.split(sep)[0], /^renttruth-publication-integration-/);
  assert.ok(!isAbsolute(fromTemp));
  assert.deepEqual((await admin.query(`SELECT datname FROM pg_database
    WHERE NOT datistemplate AND datname NOT IN ('postgres', current_database())`)).rows, []);
  assert.deepEqual((await admin.query(`SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_%'
    AND nspname NOT IN ('public', 'information_schema')`)).rows, []);
  const hostRules = (await admin.query("SELECT address, auth_method FROM pg_hba_file_rules WHERE type = 'host'")).rows;
  assert.ok(hostRules.length && hostRules.every(row =>
    ["127.0.0.1", "::1"].includes(row.address) && row.auth_method === "scram-sha-256"));
  assert.equal((await admin.query("SHOW listen_addresses")).rows[0].listen_addresses, "127.0.0.1");

  await seedDatabase(sql => admin.query(sql));
  const password = randomBytes(24).toString("hex");
  await admin.query(`CREATE ROLE publication_test_operator LOGIN PASSWORD '${password}';
    GRANT renttruth_catalog_publisher TO publication_test_operator;`);
  const operatorUrl = new URL(url);
  operatorUrl.username = "publication_test_operator";
  operatorUrl.password = password;
  const operators = [new pg.Client({ connectionString: operatorUrl.href }), new pg.Client({ connectionString: operatorUrl.href })];
  t.after(async () => { await Promise.all(operators.map(client => client.end())); });
  await Promise.all(operators.map(client => client.connect()));
  const [operator, concurrent] = operators;
  await Promise.all(operators.map(client => client.query("SET ROLE renttruth_catalog_publisher")));
  for (const sql of [
    "UPDATE public.buildings SET published_at = now()",
    "SELECT * FROM catalog_import.publication_plan_rows",
    "SELECT * FROM catalog_import.publication_batch_receipts",
    "SELECT * FROM catalog_import.publication_events",
    "SELECT catalog_import.build_publication_snapshot('publish', current_database(), 1, NULL)",
    "SELECT catalog_import.write_publication_batch(NULL, NULL, NULL, NULL, NULL, NULL, NULL)",
  ]) await assert.rejects(operator.query(sql), { code: "42501" });

  const stalePlan = await newPlan(operator);
  await admin.query("UPDATE catalog_import.building_publication_evidence SET recorded_at = now()");
  await assert.rejects(applyPlan(operator, stalePlan, confirmation(stalePlan)), /stale/i);
  assert.equal((await admin.query("SELECT status FROM catalog_import.publication_plans WHERE plan_id = $1",
    [stalePlan.planId])).rows[0].status, "stale");

  const publish = await newPlan(operator);
  await admin.query(`
    CREATE FUNCTION public.reject_test_publication() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic publication failure'; END $$;
    CREATE TRIGGER reject_test_publication BEFORE UPDATE OF published_at ON public.buildings
      FOR EACH ROW EXECUTE FUNCTION public.reject_test_publication();
  `);
  await assert.rejects(applyPlan(operator, publish, confirmation(publish)), /synthetic publication failure/);
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM catalog_import.publication_event_buildings")).rows[0].count, 0);
  await assertCatalogLookup(admin, false);
  await admin.query("DROP TRIGGER reject_test_publication ON public.buildings");

  const operationId = randomUUID();
  let lockAcquired;
  const locked = new Promise(resolveLock => { lockAcquired = resolveLock; });
  const trackedOperator = {
    async query(sql, parameters) {
      const result = await operator.query(sql, parameters);
      if (sql === importLockSql) lockAcquired();
      return result;
    },
  };
  const publishing = applyPlan(loseCommitResponse(trackedOperator), publish, confirmation(publish), operationId);
  await Promise.race([locked, publishing]);
  const [lost, recovered] = await Promise.allSettled([
    publishing,
    applyPlan(concurrent, publish, confirmation(publish)),
  ]);
  assert.equal(lost.status, "rejected");
  assert.match(lost.reason.message, /commit could not be confirmed/i);
  assert.equal(recovered.status, "fulfilled");
  assert.equal(recovered.value, operationId);
  assert.equal(await applyPlan(operator, publish, confirmation(publish)), recovered.value);
  assert.deepEqual((await admin.query(`SELECT event_type FROM catalog_import.publication_events
    WHERE operation_id = $1 ORDER BY happened_at`, [recovered.value])).rows.map(row => row.event_type), ["started", "applied"]);
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM catalog_import.publication_event_buildings")).rows[0].count, 1);
  await assertCatalogLookup(admin, true);
  await admin.query("SET ROLE anon");
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM public.catalog_public_building_profiles")).rows[0].count, 1);
  await admin.query("RESET ROLE");
  await admin.query("UPDATE catalog_import.publication_plans SET expires_at = now() WHERE plan_id = $1", [publish.planId]);
  assert.ok((await operator.query("SELECT * FROM catalog_import.clean_expired_publication_snapshot()")).rows[0].complete);
  const compensation = await newPlan(operator, "unpublish", recovered.value);
  await applyPlan(operator, compensation, confirmation(compensation));
  await assertCatalogLookup(admin, false);

  const republish = await newPlan(operator);
  await applyPlan(operator, republish, confirmation(republish));
  await assertCatalogLookup(admin, true);
  const unpublish = await newPlan(operator, "unpublish");
  await applyPlan(operator, unpublish, confirmation(unpublish));
  await assertCatalogLookup(admin, false);
  await admin.query("SET ROLE anon");
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM public.catalog_public_building_profiles")).rows[0].count, 0);
  await admin.query("RESET ROLE");

  const publishWithoutBinLater = await newPlan(operator);
  await applyPlan(operator, publishWithoutBinLater, confirmation(publishWithoutBinLater));
  await admin.query("DELETE FROM public.building_identifiers WHERE building_id = $1 AND identifier_type = 'bin'", [buildingId]);
  const withoutBin = await newPlan(operator, "unpublish");
  assert.equal(withoutBin.candidates[0].bin, null);
  await applyPlan(operator, withoutBin, confirmation(withoutBin));
  assert.equal((await admin.query("SELECT published_at FROM public.buildings WHERE id = $1", [buildingId])).rows[0].published_at, null);

  // Use an empty database of the protected name inside this verified disposable cluster.
  await admin.query("CREATE DATABASE renttruth_full_catalog");
  const protectedUrl = new URL(url);
  protectedUrl.pathname = "/renttruth_full_catalog";
  const protectedAdmin = new pg.Client({ connectionString: protectedUrl.href });
  await protectedAdmin.connect();
  try {
    for (const migration of migrations) {
      const sql = await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8");
      // Roles already exist in this cluster. Only the synthetic database schemas are provisioned here.
      await protectedAdmin.query(sql.replace(/^create role [^;]+;\r?$/gim, ""));
    }
    await protectedAdmin.query("SET SESSION AUTHORIZATION publication_test_operator; SET ROLE renttruth_catalog_publisher");
    for (const sql of [
      "SELECT catalog_import.create_publication_plan('publish', current_database(), 1)",
      "SELECT catalog_import.seal_publication_plan(NULL, NULL, NULL, NULL)",
      "SELECT catalog_import.apply_publication_plan_batch(NULL, NULL, NULL, NULL, NULL, NULL, NULL)",
      "SELECT catalog_import.record_publication_plan_failure(NULL, NULL, NULL, NULL, NULL, NULL)",
      "SELECT * FROM catalog_import.clean_expired_publication_snapshot()",
    ]) await assert.rejects(protectedAdmin.query(sql), /protected renttruth_full_catalog/);
  } finally {
    await protectedAdmin.end();
    await admin.query("DROP DATABASE renttruth_full_catalog");
  }
});
