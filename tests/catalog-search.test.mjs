import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { executeCatalogAddressAutocomplete } from "../src/lib/server/catalog-address-autocomplete-core.ts";
import { executeCatalogBuildingSearch } from "../src/lib/server/catalog-search-core.ts";
import { executeCatalogBuildingProfile } from "../src/lib/server/catalog-profile-core.ts";

const migrations = [
  "20261203000100_create_building_catalog.sql",
  "20261203000200_create_catalog_import_watermarks.sql",
  "20261203000300_create_catalog_import_runs.sql",
  "20261207000100_create_catalog_reader_role.sql",
  "20261207000200_create_building_address_prefix_index.sql",
  "20261207000300_create_building_address_exact_index.sql",
];

async function applyMigrations(database) {
  const execute = database.exec
    ? (sql) => database.exec(sql)
    : (sql) => database.query(sql);
  await execute("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
  for (const migration of migrations) {
    await execute(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  }
}

async function seedCatalog(database) {
  const execute = database.exec
    ? (sql) => database.exec(sql)
    : (sql) => database.query(sql);
  await execute(`
    INSERT INTO public.buildings (id, source_name, retrieved_at, published_at) VALUES
      ('00000000-0000-0000-0000-000000000001', 'synthetic', now(), now() - interval '1 day'),
      ('00000000-0000-0000-0000-000000000002', 'synthetic', now(), now() - interval '1 day'),
      ('00000000-0000-0000-0000-000000000003', 'synthetic', now(), now() - interval '1 day'),
      ('00000000-0000-0000-0000-000000000004', 'synthetic', now(), NULL),
      ('00000000-0000-0000-0000-000000000005', 'synthetic', now(), now() + interval '1 day'),
      ('00000000-0000-0000-0000-000000000006', 'synthetic', now(), now() - interval '1 day');

    INSERT INTO public.building_identifiers
      (building_id, identifier_type, identifier_value, source_name, retrieved_at, verified_at)
    VALUES
      ('00000000-0000-0000-0000-000000000001', 'bin', '1000001', 'synthetic', now(), now()),
      ('00000000-0000-0000-0000-000000000001', 'base_bbl', '1000000001', 'synthetic', now(), NULL),
      ('00000000-0000-0000-0000-000000000001', 'mappluto_bbl', '1000000001', 'synthetic', now(), NULL),
      ('00000000-0000-0000-0000-000000000002', 'bin', '2000001', 'synthetic', now(), now()),
      ('00000000-0000-0000-0000-000000000002', 'base_bbl', '1000000001', 'synthetic', now(), NULL),
      ('00000000-0000-0000-0000-000000000003', 'bin', '3000001', 'synthetic', now(), now()),
      ('00000000-0000-0000-0000-000000000003', 'base_bbl', '3000000001', 'synthetic', now(), NULL),
      ('00000000-0000-0000-0000-000000000004', 'bin', '4000001', 'synthetic', now(), now()),
      ('00000000-0000-0000-0000-000000000005', 'bin', '5000001', 'synthetic', now(), now()),
      ('00000000-0000-0000-0000-000000000006', 'bin', '3000002', 'synthetic', now(), now());

    INSERT INTO public.building_addresses
      (building_id, borough_code, house_number, street_name, postal_code, is_primary, source_name, retrieved_at)
    VALUES
      ('00000000-0000-0000-0000-000000000001', 4, '37-12', '28th Avenue', '11103', false, 'synthetic', now()),
      ('00000000-0000-0000-0000-000000000001', 4, '37-14', '28th Avenue', '11103', true, 'synthetic', now()),
      ('00000000-0000-0000-0000-000000000002', 3, '37-12', '28th Avenue', '11249', true, 'synthetic', now()),
      ('00000000-0000-0000-0000-000000000003', 4, '37-12', '28th Avenue', '11104', true, 'synthetic', now()),
      ('00000000-0000-0000-0000-000000000004', 4, '37-12', '28th Avenue', '11103', true, 'synthetic', now()),
      ('00000000-0000-0000-0000-000000000005', 4, '37-12', '28th Avenue', '11103', true, 'synthetic', now());

    UPDATE public.buildings SET latitude = 12.345, longitude = -54.321,
      source_name = 'NYC BUILDING_P (u9wf-3gbt)', source_record_id = 'DOITT-001',
      source_updated_at = now() - interval '2 days'
    WHERE id = '00000000-0000-0000-0000-000000000001';

    UPDATE public.building_identifiers SET
      source_name = 'NYC BUILDING (5zhs-2jue)', source_record_id = 'DOITT-001',
      source_updated_at = now() - interval '2 days'
    WHERE building_id = '00000000-0000-0000-0000-000000000001';

    UPDATE public.building_addresses
    SET source_name = 'NYC PAD (bc8t-ecyu)'
    WHERE building_id = '00000000-0000-0000-0000-000000000001';
  `);

  for (let index = 0; index < 22; index += 1) {
    const bin = String(1001000 + index);
    const buildingId = `00000000-0000-0001-0000-${String(index + 1).padStart(12, "0")}`;
    await database.query(`
      INSERT INTO public.buildings (id, source_name, retrieved_at, published_at)
      VALUES ($1, 'synthetic', now(), now() - interval '1 day')
    `, [buildingId]);
    await database.query(`
      INSERT INTO public.building_identifiers
        (building_id, identifier_type, identifier_value, source_name, retrieved_at, verified_at)
      VALUES
        ($1, 'bin', $2, 'synthetic', now(), now()),
        ($1, 'base_bbl', '1000000002', 'synthetic', now(), NULL)
    `, [buildingId, bin]);
  }

  await execute(`
    UPDATE public.building_addresses
    SET house_number = ' 37-12  ', street_name = ' 28TH   Avenue '
    WHERE building_id = '00000000-0000-0000-0000-000000000002';
  `);
}

async function seedAutocompleteLimitFixtures(database) {
  for (let index = 0; index < 10; index += 1) {
    const buildingId = `00000000-0000-0002-0000-${String(index + 1).padStart(12, "0")}`;
    await database.query(`
      INSERT INTO public.buildings (id, source_name, retrieved_at, published_at)
      VALUES ($1, 'synthetic-autocomplete', now(), now() - interval '1 day')
    `, [buildingId]);
    await database.query(`
      INSERT INTO public.building_identifiers
        (building_id, identifier_type, identifier_value, source_name, retrieved_at, verified_at)
      VALUES ($1, 'bin', $2, 'synthetic-autocomplete', now(), now())
    `, [buildingId, String(1011000 + index)]);
    await database.query(`
      INSERT INTO public.building_addresses
        (building_id, borough_code, house_number, street_name, postal_code, is_primary, source_name, retrieved_at)
      VALUES ($1, 1, $2, 'Limit Street', '10001', true, 'synthetic-autocomplete', now())
    `, [buildingId, String(9100 + index)]);
  }
}

async function assertSearchScenarios(database) {
  const statements = new Map();
  const search = (query) => executeCatalogBuildingSearch(query, (sql, parameters) => {
    if (!statements.has(query.kind)) statements.set(query.kind, { sql, parameters });
    return database.query(sql, parameters);
  });

  assert.deepEqual(await search({ kind: "bin", bin: "1000001" }), {
    kind: "matches",
    matches: [{ bin: "1000001", address: "37-14 28th Avenue, Queens, NY 11103", housing: "unknown" }],
  });
  assert.deepEqual(await search({ kind: "bin", bin: "3000002" }), {
    kind: "matches",
    matches: [{ bin: "3000002", address: "Address not recorded", housing: "unknown" }],
  });

  const bySharedBbl = await search({ kind: "bbl", bbl: "1000000001" });
  assert.equal(bySharedBbl.kind, "ambiguous");
  assert.deepEqual(bySharedBbl.matches.map(({ bin }) => bin), ["1000001", "2000001"]);

  const alternateAddress = await search({
    kind: "address",
    address: "  37-12   28th Avenue Apt 2B, Queens, NY 11103 ",
  });
  assert.deepEqual(alternateAddress, {
    kind: "matches",
    matches: [{ bin: "1000001", address: "37-12 28th Avenue, Queens, NY 11103", housing: "unknown" }],
  });
  assert.deepEqual(
    (await search({ kind: "address", address: "37-12 28th avenue", borough: "Brooklyn" })).matches.map(({ bin }) => bin),
    ["2000001"],
  );

  const ambiguousAddress = await search({ kind: "address", address: "37-12 28th Avenue" });
  assert.equal(ambiguousAddress.kind, "ambiguous");
  assert.deepEqual(ambiguousAddress.matches.map(({ bin }) => bin), ["2000001", "1000001", "3000001"]);
  assert.deepEqual(
    (await search({ kind: "address", address: "37-12 28th Avenue", borough: "Queens" })).matches.map(({ bin }) => bin),
    ["1000001", "3000001"],
  );
  assert.deepEqual(
    (await search({ kind: "address", address: "37-12 28th Avenue", zip: "11103" })).matches.map(({ bin }) => bin),
    ["1000001"],
  );

  assert.deepEqual(await search({ kind: "bin", bin: "4000001" }), { kind: "empty", matches: [] });
  assert.deepEqual(await search({ kind: "bin", bin: "5000001" }), { kind: "empty", matches: [] });
  assert.equal((await search({ kind: "bbl", bbl: "1000000002" })).matches.length, 20);
  const capped = await search({ kind: "bbl", bbl: "1000000002" });
  assert.equal(capped.kind, "ambiguous");
  assert.equal(capped.incomplete, true);
  assert.equal(new Set(capped.matches.map(({ bin }) => bin)).size, 20);

  let called = false;
  assert.deepEqual(await executeCatalogBuildingSearch(
    { kind: "bin", bin: "1000001' OR 1=1", unexpected: true },
    async () => { called = true; return { rows: [] }; },
  ), { kind: "invalid", matches: [] });
  assert.equal(called, false);

  const injection = await search({
    kind: "address",
    address: "1 Main Street' OR '1'='1",
  });
  assert.deepEqual(injection, { kind: "empty", matches: [] });
  assert.equal((await database.query("SELECT count(*)::int AS count FROM public.buildings")).rows[0].count, 26);

  assert.deepEqual(await search({ kind: "address", address: "37-12 28th Avenue, Queens", borough: "Brooklyn" }), {
    kind: "invalid",
    matches: [],
  });

  const secret = "postgresql://test-user:test-password@remote.invalid/test";
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    assert.deepEqual(await executeCatalogBuildingSearch(
      { kind: "bin", bin: "1000001" },
      async () => { throw Object.assign(new Error(secret), { code: "ECONNREFUSED" }); },
    ), { kind: "unavailable", matches: [] });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(logged, [["Building catalog search failed", { code: "ECONNREFUSED" }]]);
  assert.equal(JSON.stringify(logged).includes(secret), false);
  return statements;
}

async function assertAddressAutocompleteScenarios(database) {
  const statements = [];
  const autocomplete = (query) => executeCatalogAddressAutocomplete(query, (sql, parameters) => {
    statements.push({ sql, parameters });
    return database.query(sql, parameters);
  });

  const prefixMatches = await autocomplete({ query: "37-1" });
  assert.equal(prefixMatches.kind, "matches");
  assert.deepEqual(new Set(prefixMatches.matches.map(({ bin }) => bin)), new Set(["1000001", "2000001", "3000001"]));
  assert.equal(prefixMatches.matches.length, 3);
  assert.ok(prefixMatches.matches.some(({ bin, address }) =>
    bin === "1000001" && address === "37-14 28th Avenue, Queens, NY 11103"));

  const queensMatches = await autocomplete({ query: "37-12 28th avenue, Queens, NY 1110" });
  assert.equal(queensMatches.kind, "matches");
  assert.deepEqual(new Set(queensMatches.matches.map(({ bin }) => bin)), new Set(["1000001", "3000001"]));

  const alternativeAddress = await autocomplete({ query: "37-12 28th avenue" });
  assert.equal(alternativeAddress.kind, "matches");
  assert.deepEqual(new Set(alternativeAddress.matches.map(({ bin }) => bin)), new Set(["1000001", "2000001", "3000001"]));

  const capture = statements[0];
  assert.match(capture.sql, /LIMIT 8/);
  assert.equal(capture.parameters[0], "37-1");
  assert.equal(capture.parameters[1], "37-2");
  assert.equal(capture.sql.includes("37-1"), false);

  const zipCapture = statements[1];
  assert.deepEqual(zipCapture.parameters, ["37-12 28th avenue", "37-12 28th avenuf", 4, "1110"]);

  let called = false;
  for (const invalid of [
    { query: "ab" },
    { query: "Main Street" },
    { query: "37-12 avenue", unexpected: true },
    { query: "37-12 avenue%' OR 1=1" },
    { query: "37-12 avenue".repeat(20) },
  ]) {
    assert.deepEqual(await executeCatalogAddressAutocomplete(invalid, async () => {
      called = true;
      return { rows: [] };
    }), { kind: "invalid", matches: [] });
  }
  assert.equal(called, false);

  assert.deepEqual(await autocomplete({ query: "88-99 Nowhere Street" }), { kind: "empty", matches: [] });
  assert.deepEqual(await autocomplete({ query: "37-12 28th Avenue, Brooklyn" }), {
    kind: "matches",
    matches: [{ bin: "2000001", address: "37-12 28TH   Avenue, Brooklyn, NY 11249" }],
  });

  const limitedMatches = await autocomplete({ query: "910" });
  assert.equal(limitedMatches.kind, "matches");
  assert.equal(limitedMatches.matches.length, 8);

  return statements[0];
}

async function assertBuildingProfileScenarios(database) {
  let statement;
  const profile = await executeCatalogBuildingProfile(" 1000001 ", (sql, parameters) => {
    statement = { sql, parameters };
    return database.query(sql, parameters);
  });
  assert.equal(profile.kind, "building");
  assert.equal(profile.id, "00000000-0000-0000-0000-000000000001");
  assert.equal(profile.bin, "1000001");
  assert.equal(profile.baseBbl, "1000000001");
  assert.equal(profile.mapPlutoBbl, "1000000001");
  assert.equal(profile.borough, "Queens");
  assert.equal(profile.zip, "11103");
  assert.deepEqual(profile.coordinates, { latitude: 12.345, longitude: -54.321 });
  assert.deepEqual(profile.addresses, [
    "37-14 28th Avenue, Queens, NY 11103",
    "37-12 28th Avenue, Queens, NY 11103",
  ]);
  assert.deepEqual(profile.addressDetails.map(({ isPrimary }) => isPrimary), [true, false]);
  assert.equal(profile.year, null);
  assert.equal(profile.roofHeight, null);
  assert.equal(profile.registered, null);
  assert.deepEqual(profile.sources.map(({ label, url }) => [label, url]), [
    ["NYC BUILDING", "https://data.cityofnewyork.us/d/5zhs-2jue"],
    ["NYC BUILDING_P", "https://data.cityofnewyork.us/d/u9wf-3gbt"],
    ["NYC PAD", "https://data.cityofnewyork.us/d/bc8t-ecyu"],
  ]);
  assert.equal(profile.provenance.length, 6);
  assert.ok(profile.provenance.some(({ sourceUpdatedAt }) => sourceUpdatedAt === null));
  assert.ok(profile.provenance.some(({ sourceUpdatedAt }) => typeof sourceUpdatedAt === "string"));
  assert.ok(profile.provenance.every(({ retrievedAt }) => Number.isFinite(Date.parse(retrievedAt))));
  assert.equal(statement.parameters[0], "1000001");
  assert.equal(statement.sql.includes("1000001"), false);

  const missingLocation = await executeCatalogBuildingProfile("2000001", (sql, parameters) =>
    database.query(sql, parameters));
  assert.equal(missingLocation.kind, "building");
  assert.equal(missingLocation.coordinates, null);
  assert.equal(missingLocation.borough, "Brooklyn");
  assert.equal(missingLocation.zip, "11249");

  const missingAddress = await executeCatalogBuildingProfile("3000002", (sql, parameters) =>
    database.query(sql, parameters));
  assert.equal(missingAddress.kind, "building");
  assert.deepEqual(missingAddress.addresses, []);
  assert.equal(missingAddress.borough, null);
  assert.equal(missingAddress.zip, null);
  assert.deepEqual(missingAddress.sources, []);

  assert.equal(await executeCatalogBuildingProfile("4000001", (sql, parameters) => database.query(sql, parameters)), null);
  assert.equal(await executeCatalogBuildingProfile("5000001", (sql, parameters) => database.query(sql, parameters)), null);
  assert.equal(await executeCatalogBuildingProfile("1000009", (sql, parameters) => database.query(sql, parameters)), null);

  let called = false;
  assert.deepEqual(await executeCatalogBuildingProfile(
    "1000001' OR 1=1",
    async () => { called = true; return { rows: [] }; },
  ), { kind: "invalid" });
  assert.equal(called, false);

  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    assert.deepEqual(await executeCatalogBuildingProfile("1000001", async () => {
      throw Object.assign(new Error("private db connection details"), { code: "ECONNREFUSED" });
    }), { kind: "unavailable" });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(logged, [["Building catalog profile failed", { code: "ECONNREFUSED" }]]);
  return statement;
}

async function seedPlanData(client) {
  await client.query(`
    CREATE TEMP TABLE catalog_search_plan_fixture AS
    SELECT generate_series AS sequence, gen_random_uuid() AS building_id
    FROM generate_series(1, 20000)
  `);
  await client.query(`
    INSERT INTO public.buildings (id, source_name, retrieved_at, published_at)
    SELECT building_id, 'synthetic-plan', now(), now() - interval '1 day'
    FROM catalog_search_plan_fixture
  `);
  await client.query(`
    INSERT INTO public.building_identifiers
      (building_id, identifier_type, identifier_value, source_name, retrieved_at, verified_at)
    SELECT building_id, 'bin', '56' || lpad(sequence::text, 5, '0'),
      'synthetic-plan', now(), now()
    FROM catalog_search_plan_fixture
    UNION ALL
    SELECT building_id, 'base_bbl', '5' || lpad((sequence + 300000)::text, 9, '0'),
      'synthetic-plan', now(), NULL
    FROM catalog_search_plan_fixture
  `);
  await client.query(`
    INSERT INTO public.building_addresses
      (building_id, borough_code, house_number, street_name, postal_code, is_primary, source_name, retrieved_at)
    SELECT building_id, 5, (sequence + 100000)::text, 'Plan Street', '10001', true,
      'synthetic-plan', now()
    FROM catalog_search_plan_fixture
  `);
  await client.query("ANALYZE public.buildings; ANALYZE public.building_identifiers; ANALYZE public.building_addresses");
}

test("catalog search and profile validate identifiers, addresses, publication and database errors", async (t) => {
  const database = new PGlite();
  t.after(() => database.close());
  await applyMigrations(database);
  await seedCatalog(database);
  await database.exec(`
    CREATE ROLE renttruth_test_app LOGIN NOBYPASSRLS;
    GRANT renttruth_catalog_reader TO renttruth_test_app;
    SET ROLE renttruth_test_app;
  `);

  await assertSearchScenarios(database);
  await database.exec("RESET ROLE");
  await seedAutocompleteLimitFixtures(database);
  await database.exec("SET ROLE renttruth_test_app");
  await assertAddressAutocompleteScenarios(database);
  await assertBuildingProfileScenarios(database);
  await assert.rejects(database.query("SELECT * FROM catalog_import.import_runs"), { code: "42501" });
});

test("catalog search reports an actual pg.Pool connection failure safely", async (t) => {
  const { Pool } = await import("pg");
  const pool = new Pool({
    host: "127.0.0.1",
    port: 1,
    database: "renttruth_test_unavailable",
    user: "renttruth_test",
    connectionTimeoutMillis: 250,
    max: 1,
  });
  t.after(() => pool.end());

  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    assert.deepEqual(await executeCatalogBuildingSearch(
      { kind: "bin", bin: "1000001" },
      (sql, parameters) => pool.query(sql, parameters),
    ), { kind: "unavailable", matches: [] });
    assert.deepEqual(await executeCatalogBuildingProfile(
      "1000001",
      (sql, parameters) => pool.query(sql, parameters),
    ), { kind: "unavailable" });
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(logged, [
    ["Building catalog search failed", { code: "ECONNREFUSED" }],
    ["Building catalog profile failed", { code: "ECONNREFUSED" }],
  ]);
});

const integrationUrl = process.env.RENTTRUTH_TEST_DATABASE_URL;
test("PostgreSQL 18.6 integration search and profile use only a local disposable database", {
  skip: integrationUrl ? false : "Set RENTTRUTH_TEST_DATABASE_URL to an empty local renttruth_test_* database",
}, async (t) => {
  const connection = new URL(integrationUrl);
  const databaseName = decodeURIComponent(connection.pathname.slice(1));
  assert.ok(["127.0.0.1", "[::1]"].includes(connection.hostname), "PostgreSQL integration tests must use a numeric loopback address");
  assert.match(databaseName, /^renttruth_test_[a-f0-9]{8,32}$/);

  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: integrationUrl, max: 1 });
  const client = await pool.connect();
  t.after(async () => {
    client.release();
    await pool.end();
  });

  assert.equal((await client.query("SHOW server_version")).rows[0].server_version, "18.6");
  const dataDirectory = resolve((await client.query("SHOW data_directory")).rows[0].data_directory);
  const relativeDataDirectory = relative(resolve(tmpdir()), dataDirectory);
  assert.ok(relativeDataDirectory && relativeDataDirectory !== ".." &&
    !relativeDataDirectory.startsWith(`..${sep}`) && !isAbsolute(relativeDataDirectory),
  "PostgreSQL cluster data directory must be under the system temporary directory");
  const otherDatabases = await client.query(`
    SELECT datname FROM pg_database
    WHERE NOT datistemplate AND datname NOT IN ('postgres', current_database())
  `);
  assert.deepEqual(otherDatabases.rows, [], "Temporary PostgreSQL cluster must not contain other databases");
  const userSchemas = await client.query(`
    SELECT nspname FROM pg_namespace
    WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('public', 'information_schema')
  `);
  assert.deepEqual(userSchemas.rows, [], "Temporary test database must not contain user schemas");
  const userRelations = await client.query(`
    SELECT namespace.nspname, relation.relname
    FROM pg_class AS relation
    JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname NOT LIKE 'pg_%'
      AND namespace.nspname <> 'information_schema'
      AND relation.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  `);
  assert.deepEqual(userRelations.rows, [], "Temporary test database must not contain user relations");
  await applyMigrations(client);
  await seedCatalog(client);
  await client.query("SET ROLE renttruth_catalog_reader");
  const statements = await assertSearchScenarios(client);
  await client.query("RESET ROLE");
  await seedAutocompleteLimitFixtures(client);
  await client.query("SET ROLE renttruth_catalog_reader");
  const autocompleteStatement = await assertAddressAutocompleteScenarios(client);
  const profileStatement = await assertBuildingProfileScenarios(client);
  await assert.rejects(client.query("SELECT * FROM catalog_import.import_runs"), { code: "42501" });

  await client.query("RESET ROLE");
  await seedPlanData(client);
  await client.query("SET ROLE renttruth_catalog_reader; SET enable_seqscan = off");
  const expectedIndexes = new Map([
    ["bin", "building_identifiers_bin_unique"],
    ["bbl", "building_identifiers_bbl_lookup"],
    ["address", "building_addresses_exact_lookup"],
  ]);
  for (const [kind, indexName] of expectedIndexes) {
    const { sql, parameters } = statements.get(kind);
    const plan = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, parameters);
    assert.ok(JSON.stringify(plan.rows[0]["QUERY PLAN"]).includes(indexName), `${kind} plan should use ${indexName}`);
  }
  const autocompletePlan = await client.query(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${autocompleteStatement.sql}`,
    autocompleteStatement.parameters,
  );
  assert.ok(
    JSON.stringify(autocompletePlan.rows[0]["QUERY PLAN"]).includes("building_addresses_normalized_prefix_lookup"),
    "address autocomplete plan should use the normalized prefix index",
  );
  const profilePlan = await client.query(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${profileStatement.sql}`,
    profileStatement.parameters,
  );
  const profilePlanText = JSON.stringify(profilePlan.rows[0]["QUERY PLAN"]);
  assert.ok(profilePlanText.includes("building_identifiers_bin_unique"), "profile plan should use the verified BIN index");
  assert.ok(profilePlanText.includes("building_addresses_per_building_unique"), "profile plan should use the per-building address index");
});
