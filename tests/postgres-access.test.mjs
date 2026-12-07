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
