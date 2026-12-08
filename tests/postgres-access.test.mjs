import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { postgresHealthResponse } from "../src/lib/server/postgres-health.ts";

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

async function applyMigrations(db) {
  await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
  for (const migration of migrations) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  }
}

test("catalog reader sees only currently published rows and cannot mutate or read importer state", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await applyMigrations(db);
  await db.exec(`
    CREATE ROLE renttruth_app LOGIN NOBYPASSRLS;
    GRANT renttruth_catalog_reader TO renttruth_app;

    INSERT INTO public.buildings (id, source_name, retrieved_at, published_at) VALUES
      ('00000000-0000-0000-0000-000000000001', 'fixture', now(), now() - interval '1 day'),
      ('00000000-0000-0000-0000-000000000002', 'fixture', now(), NULL),
      ('00000000-0000-0000-0000-000000000003', 'fixture', now(), now() + interval '1 day');

    INSERT INTO public.building_identifiers
      (building_id, identifier_type, identifier_value, source_name, retrieved_at, verified_at)
    VALUES
      ('00000000-0000-0000-0000-000000000001', 'bin', '1000001', 'fixture', now(), now()),
      ('00000000-0000-0000-0000-000000000002', 'bin', '1000002', 'fixture', now(), now()),
      ('00000000-0000-0000-0000-000000000003', 'bin', '1000003', 'fixture', now(), now());

    INSERT INTO public.building_addresses
      (building_id, borough_code, house_number, street_name, source_name, retrieved_at)
    VALUES
      ('00000000-0000-0000-0000-000000000001', 1, '1', 'Published Street', 'fixture', now()),
      ('00000000-0000-0000-0000-000000000002', 1, '2', 'Unpublished Street', 'fixture', now()),
      ('00000000-0000-0000-0000-000000000003', 1, '3', 'Scheduled Street', 'fixture', now());

    UPDATE public.building_identifiers
    SET source_name = 'NYC BUILDING (5zhs-2jue)', source_record_id = 'DOITT-001'
    WHERE building_id = '00000000-0000-0000-0000-000000000001';
    UPDATE public.building_addresses
    SET source_name = 'NYC PAD (bc8t-ecyu)'
    WHERE building_id = '00000000-0000-0000-0000-000000000001';

    INSERT INTO catalog_import.import_runs
      (id, scope, snapshot_sha256, rules_version, eligible_bins, processed_bins,
       inserted_buildings, updated_buildings, unchanged_buildings)
    VALUES ('00000000-0000-0000-0000-000000000010', 'full', repeat('a', 64), 3, 1, 1, 1, 0, 0);

    INSERT INTO catalog_import.building_publication_evidence
      (building_id, bin, import_run_id, rules_version, snapshot_sha256,
       expected_addresses, expected_identifiers, issues, verified_address_count)
    SELECT building.id, '1000001', '00000000-0000-0000-0000-000000000010', 3, repeat('a', 64),
      jsonb_build_array(jsonb_build_object(
        'boroughCode', 1, 'houseNumber', '1', 'streetName', 'Published Street',
        'postalCode', NULL, 'sourceName', 'NYC PAD (bc8t-ecyu)',
        'sourceRecordId', NULL, 'sourceUpdatedAt', NULL
      )),
      jsonb_build_array(jsonb_build_object(
        'identifierType', 'bin', 'identifierValue', '1000001',
        'sourceName', 'NYC BUILDING (5zhs-2jue)', 'sourceRecordId', 'DOITT-001',
        'sourceUpdatedAt', NULL
      )),
      '[]'::jsonb, 1
    FROM public.buildings building
    WHERE building.id = '00000000-0000-0000-0000-000000000001';

    INSERT INTO catalog_import.source_watermarks
      (dataset_id, revision, released_at, sha256, record_count)
    VALUES ('5zhs-2jue', 'fixture', now(), repeat('a', 64), 1);
  `);

  const { rows: roleState } = await db.query(`
    SELECT role.rolbypassrls AS bypasses_rls,
      has_table_privilege('renttruth_app', 'public.buildings', 'SELECT') AS can_read,
      has_table_privilege('renttruth_app', 'public.buildings', 'INSERT, UPDATE, DELETE, TRUNCATE') AS can_write,
      has_schema_privilege('renttruth_app', 'public', 'CREATE') AS can_create_objects,
      has_table_privilege('renttruth_app', 'catalog_import.source_watermarks', 'SELECT') AS can_read_import,
      has_schema_privilege('renttruth_app', 'catalog_import', 'USAGE') AS can_use_import_schema,
      (SELECT count(*) FROM pg_class WHERE relowner = role.oid) AS owned_tables
    FROM pg_roles AS role WHERE role.rolname = 'renttruth_app'
  `);
  assert.deepEqual(roleState[0], {
    bypasses_rls: false,
    can_read: true,
    can_write: false,
    can_create_objects: false,
    can_read_import: false,
    can_use_import_schema: false,
    owned_tables: 0,
  });

  const { rows: publicationPermissions } = await db.query(`
    SELECT
      has_column_privilege('renttruth_catalog_publisher', 'public.buildings', 'published_at', 'UPDATE') AS publisher_can_publish,
      has_column_privilege('renttruth_catalog_publication_writer', 'public.buildings', 'published_at', 'UPDATE') AS writer_can_publish,
      has_function_privilege('renttruth_catalog_publisher',
        'catalog_import.apply_publication_state(uuid,text,text,integer,integer,text,text,integer,text,uuid,timestamp with time zone,jsonb)',
        'EXECUTE') AS publisher_can_apply,
      has_function_privilege('renttruth_catalog_publisher',
        'catalog_import.apply_publication_plan_batch(uuid,integer,uuid,text,integer,text,jsonb)',
        'EXECUTE') AS publisher_can_apply_plan,
      (SELECT owner.rolname FROM pg_proc function
        JOIN pg_roles owner ON owner.oid = function.proowner
        WHERE function.oid = 'catalog_import.building_is_publishable(uuid)'::regprocedure) AS eligibility_function_owner,
      has_column_privilege('renttruth_catalog_publisher', 'public.buildings', 'latitude', 'UPDATE') AS publisher_can_edit_catalog,
      has_table_privilege('renttruth_catalog_publisher', 'public.building_addresses', 'UPDATE') AS publisher_can_edit_addresses,
      has_table_privilege('renttruth_catalog_publisher', 'catalog_import.publication_events', 'SELECT, INSERT') AS publisher_can_read_or_write_log,
      has_table_privilege('renttruth_catalog_publisher', 'catalog_import.publication_events', 'UPDATE, DELETE, TRUNCATE') AS publisher_can_rewrite_log,
      has_table_privilege('renttruth_catalog_publisher', 'catalog_import.publication_plans', 'SELECT, INSERT, UPDATE, DELETE') AS publisher_can_access_plan_table,
      has_table_privilege('service_role', 'catalog_import.publication_events', 'SELECT, INSERT') AS importer_can_read_publication_log,
      has_table_privilege('renttruth_catalog_reader', 'catalog_import.building_publication_evidence', 'SELECT') AS reader_can_read_evidence,
      has_table_privilege('renttruth_catalog_public_view_owner', 'catalog_import.publication_events', 'SELECT') AS view_owner_can_read_log
  `);
  assert.deepEqual(publicationPermissions[0], {
    publisher_can_publish: false,
    writer_can_publish: true,
    publisher_can_apply: false,
    publisher_can_apply_plan: true,
    eligibility_function_owner: "renttruth_catalog_public_view_owner",
    publisher_can_edit_catalog: false,
    publisher_can_edit_addresses: false,
    publisher_can_read_or_write_log: false,
    publisher_can_rewrite_log: false,
    publisher_can_access_plan_table: false,
    importer_can_read_publication_log: false,
    reader_can_read_evidence: false,
    view_owner_can_read_log: false,
  });

  await db.exec("SET ROLE renttruth_app");
  assert.deepEqual((await db.query("SELECT id FROM public.buildings")).rows, [
    { id: "00000000-0000-0000-0000-000000000001" },
  ]);
  assert.deepEqual((await db.query("SELECT identifier_value FROM public.building_identifiers")).rows, [
    { identifier_value: "1000001" },
  ]);
  assert.deepEqual((await db.query("SELECT house_number FROM public.building_addresses")).rows, [
    { house_number: "1" },
  ]);

  for (const sql of [
    "UPDATE public.buildings SET published_at = now()",
    "INSERT INTO public.buildings (source_name, retrieved_at) VALUES ('fixture', now())",
    "DELETE FROM public.building_addresses",
    "SELECT * FROM catalog_import.source_watermarks",
  ]) {
    await assert.rejects(db.query(sql), { code: "42501" });
  }

  await db.exec("RESET ROLE; SET ROLE anon");
  await assert.rejects(db.query("SELECT id FROM public.buildings"), { code: "42501" });
  const { rows: publicRows } = await db.query("SELECT to_jsonb(profile) AS profile FROM public.catalog_public_building_profiles profile");
  assert.equal(publicRows.length, 1);
  const profileJson = JSON.stringify(publicRows[0].profile);
  for (const privateField of ["building_id", "sourceRecordId", "retrievedAt", "provenance", "isPrimary"]) {
    assert.equal(profileJson.includes(privateField), false);
  }
  await assert.rejects(db.query("SELECT * FROM catalog_import.publication_events"), { code: "42501" });
});

test("health response exposes no database errors or catalog counts", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const healthy = await postgresHealthResponse(() => db.query("SELECT 1"));
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), { connected: true });
  assert.equal(healthy.headers.get("cache-control"), "no-store");

  const secret = "postgresql://private-user:private-password@db.internal/renttruth";
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const unavailable = await postgresHealthResponse(async () => {
      throw Object.assign(new Error(secret), { code: secret });
    });
    const body = await unavailable.text();
    assert.equal(unavailable.status, 503);
    assert.equal(body, JSON.stringify({ connected: false }));
    assert.equal(unavailable.headers.get("cache-control"), "no-store");
    assert.equal(body.includes(secret), false);
    assert.equal(JSON.stringify(logged).includes(secret), false);
    assert.deepEqual(logged, [["PostgreSQL health check failed", { code: "UNKNOWN" }]]);
  } finally {
    console.error = originalError;
  }
});
