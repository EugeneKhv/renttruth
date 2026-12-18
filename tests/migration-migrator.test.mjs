import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import test from "node:test";
import pg from "pg";

const migrationsUrl = new URL("../supabase/migrations/", import.meta.url);
const planSnapshots = "20261207000600_create_catalog_publication_plan_snapshots.sql";
const writerRole = "renttruth_catalog_publication_writer";

async function migrationFiles() {
  return (await readdir(migrationsUrl)).filter(name => name.endsWith(".sql")).sort();
}

test("every schema ownership change to the publication writer follows a CREATE grant in the same migration", async () => {
  const pattern = /owner\s+to\s+renttruth_catalog_publication_writer/gi;
  const grant = /grant\s+create\s+on\s+schema\s+catalog_import\s+to\s+renttruth_catalog_publication_writer\s*;/gi;
  const revoke = /revoke\s+create\s+on\s+schema\s+catalog_import\s+from\s+renttruth_catalog_publication_writer\s*;/gi;
  for (const name of await migrationFiles()) {
    const sql = (await readFile(new URL(name, migrationsUrl), "utf8")).replace(/--.*$/gm, "");
    const events = [];
    for (const match of sql.matchAll(pattern)) events.push({ at: match.index, kind: "owner" });
    for (const match of sql.matchAll(grant)) events.push({ at: match.index, kind: "grant" });
    for (const match of sql.matchAll(revoke)) events.push({ at: match.index, kind: "revoke" });
    events.sort((a, b) => a.at - b.at);
    let granted = false;
    for (const event of events) {
      if (event.kind === "grant") granted = true;
      else if (event.kind === "revoke") granted = false;
      else {
        // The migrator owns catalog_import but may not hold CREATE for the new owner of a function yet:
        // PostgreSQL checks CREATE on the schema at the moment ownership is transferred.
        assert.ok(granted, `${name}: ownership is transferred to ${writerRole} before CREATE on catalog_import is granted`);
      }
    }
    assert.equal(granted, false, `${name}: CREATE on catalog_import must not stay granted to ${writerRole}`);
  }
  assert.ok((await readFile(new URL(planSnapshots, migrationsUrl), "utf8")).includes(writerRole));
});

const adminUrlValue = process.env.RENTTRUTH_TEST_MIGRATOR_ADMIN_URL;
test("all migrations run as a non-superuser migrator on a disposable cluster", {
  skip: adminUrlValue ? false : "Set RENTTRUTH_TEST_MIGRATOR_ADMIN_URL to a superuser URL of an empty disposable loopback cluster",
}, async t => {
  const url = new URL(adminUrlValue);
  assert.ok(["127.0.0.1", "[::1]"].includes(url.hostname));
  assert.equal(url.search, "");
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  let client;
  let cleanup = async () => {};
  // One hook, so the cleanup queries run before the admin connection is closed.
  t.after(async () => { await cleanup(); await admin.end(); });
  const { rows: [server] } = await admin.query(`SELECT current_setting('server_version_num')::int AS version,
    current_setting('data_directory') AS directory, current_setting('listen_addresses') AS addresses,
    (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`);
  assert.ok(server.version >= 180006 && server.version < 190000, "Requires stable PostgreSQL 18.6 or later 18.x");
  assert.equal(server.superuser, true);
  assert.equal(server.addresses, "127.0.0.1");
  const fromTemp = relative(resolve(tmpdir()), resolve(server.directory));
  assert.ok(!isAbsolute(fromTemp) && /^renttruth-[a-z-]*integration-/.test(fromTemp.split(sep)[0]),
    "The cluster data directory must be a disposable renttruth-*-integration-* directory in the temp folder");
  assert.deepEqual((await admin.query(`SELECT datname FROM pg_database
    WHERE NOT datistemplate AND datname <> current_database()`)).rows, []);
  assert.deepEqual((await admin.query(`SELECT rolname FROM pg_roles
    WHERE rolname LIKE 'renttruth\\_%' OR rolname IN ('anon', 'authenticated', 'service_role')`)).rows, [],
    "The cluster must not contain RentTruth or Supabase roles");

  const suffix = randomBytes(6).toString("hex");
  const migrator = `rt_test_migrator_${suffix}`;
  const database = `renttruth_test_${suffix}`;
  const password = randomBytes(24).toString("hex");
  await admin.query(`CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;`);
  // A least-privilege migrator: no SUPERUSER, no BYPASSRLS, only CREATEROLE to create the RentTruth roles, with
  // SET/INHERIT on roles it creates, as migrations need to transfer ownership and SET ROLE to them.
  await admin.query(`CREATE ROLE ${migrator} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB CREATEROLE`);
  await admin.query(`ALTER ROLE ${migrator} SET createrole_self_grant = 'set, inherit'`);
  await admin.query(`CREATE DATABASE ${database} OWNER ${migrator}`);
  const migratorUrl = new URL(url);
  migratorUrl.username = migrator;
  migratorUrl.password = password;
  migratorUrl.pathname = `/${database}`;
  client = new pg.Client({ connectionString: migratorUrl.href });
  cleanup = async () => {
    await client.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    const { rows } = await admin.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'renttruth\\_%'
      OR rolname IN ('anon', 'authenticated', 'service_role') OR rolname = $1`, [migrator]);
    for (const { rolname } of rows) await admin.query(`DROP OWNED BY "${rolname}"; DROP ROLE "${rolname}"`);
  };
  await client.connect();
  assert.equal((await client.query("SELECT rolsuper OR rolbypassrls AS privileged FROM pg_roles WHERE rolname = current_user"))
    .rows[0].privileged, false);

  for (const name of await migrationFiles()) {
    await assert.doesNotReject(client.query(await readFile(new URL(name, migrationsUrl), "utf8")), name);
  }
  const { rows: [schema] } = await client.query(`SELECT has_schema_privilege($1, 'catalog_import', 'CREATE') AS writer_create,
    has_schema_privilege('renttruth_catalog_publisher', 'catalog_import', 'CREATE') AS publisher_create`, [writerRole]);
  assert.deepEqual(schema, { writer_create: false, publisher_create: false });
  assert.equal((await client.query(`SELECT count(*)::int AS count FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.pronamespace = 'catalog_import'::regnamespace AND r.rolname = $1`, [writerRole])).rows[0].count > 0, true);
});
