import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile, realpath } from "node:fs/promises";
import { createServer as httpServer, request as httpRequest } from "node:http";
import { createServer as httpsServer } from "node:https";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { Client, Pool } from "pg";
import { chromium } from "playwright-core";
import { checkReviewSchema } from "./reviews-postgres.mjs";
import { checkEvidenceStorage, syntheticPng } from "./evidence-integration.mjs";
import { checkResidencyWorkflow, residencyHarness, seedResidencyBuilding, syntheticBin } from "./residency-integration.mjs";
import { checkReviewDrafts, reviewTestUrl } from "./review-drafts.mjs";
import { checkReviewModeration, moderationTestUrl } from "./review-moderation.mjs";
import { checkRatingLoad } from "./rating-load.mjs";
import { checkPublicBuildingFeedback } from "./public-building-feedback.mjs";
import { checkReviewCasework } from "./review-casework.mjs";
import { checkAddressSearchBrowser } from "./address-search-browser.mjs";
import { checkManagementStates, checkStage3Widths } from "./ui-stage3-browser.mjs";
import { assertFinalUiAccessibility, checkFinalUi, checkPublicUi } from "./ui-acceptance-browser.mjs";

// Next.js resolves this marker on the server. Allow only the auth modules
// under test to resolve it when executing them directly in Node.js.
const serverModules = new Set(["auth.ts", "auth-mail.ts", "auth-postgres.ts", "auth-http.ts", "auth-account.ts", "auth-access.ts", "auth-registration.ts", "residency.ts", "evidence-processing.ts", "evidence-files.ts", "evidence-gate.ts"].map(
  name => new URL(`../src/lib/server/${name}`, import.meta.url).href,
));
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only" && serverModules.has(context.parentURL)) {
      return { url: "data:text/javascript,export%20{}", shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const { authOptions, getAuth } = await import("../src/lib/server/auth.ts");
const { sendAuthMail, takeTestAuthMail } = await import("../src/lib/server/auth-mail.ts");
const { createAuthPostgresPool, getAuthPostgresPool, getAuthLockPool } = await import("../src/lib/server/auth-postgres.ts");
const { handleAuthRequest } = await import("../src/lib/server/auth-http.ts");
const { purposeDigest } = await import("../src/lib/server/auth-keys.ts");
const { readAccountSession } = await import("../src/lib/server/auth-account.ts");
const { residencyRequest } = await import("../src/lib/server/residency.ts");
const { evidencePool, evidenceService } = await import("../src/lib/server/evidence.ts");
const { createFileEvidenceStore } = await import("../src/lib/server/evidence-files.ts");
const residencyServices = { readAccountSession, residencyRequest, evidencePool, evidenceService, createFileEvidenceStore };
const { validatePostgresTransport } = await import("../src/lib/server/postgres-tls.ts");
hook.deregister();

const integrationUrl = process.env.RENTTRUTH_TEST_AUTH_DATABASE_URL;
const migrationsDirectory = new URL("../supabase/migrations/", import.meta.url);
const email = "resident@example.test";
const browserPort = process.env.RENTTRUTH_TEST_AUTH_HTTPS_PORT;
const origin = browserPort ? `https://127.0.0.1:${Number(browserPort)}` : "https://example.test";

test("production PostgreSQL requires verified TLS off loopback", t => {
  setEnvironment(t, { NODE_ENV: "production", RENTTRUTH_AUTH_DATABASE_URL: "", NODE_TLS_REJECT_UNAUTHORIZED: "1" });
  for (const hostname of ["127.0.0.1", "[::1]", "localhost", "db.example.test?sslmode=verify-full"]) {
    assert.doesNotThrow(() => validatePostgresTransport(new URL(`postgresql://app:placeholder@${hostname}`)));
  }
  for (const hostname of [
    "db.example.test", "db.example.test?sslmode=disable", "db.example.test?sslmode=require",
    "db.example.test?sslmode=verify-full&sslmode=disable", "127.0.0.1?host=db.example.test",
  ]) {
    const url = `postgresql://app:placeholder@${hostname.includes("?") ? hostname.replace("?", "/auth?") : hostname + "/auth"}`;
    assert.throws(() => validatePostgresTransport(new URL(url)), /sslmode=verify-full/);
    process.env.RENTTRUTH_AUTH_DATABASE_URL = url;
    assert.throws(() => createAuthPostgresPool());
  }
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  assert.throws(() => validatePostgresTransport(new URL("postgresql://db.example.test/auth?sslmode=verify-full")));
});

function verificationToken(url) {
  return new URLSearchParams(new URL(url).hash.slice(1)).get("token");
}

function publicRequest(operation, body, headers = {}) {
  return handleAuthRequest(new Request(`${origin}/api/auth/${operation}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }), operation);
}

function sessionCookie(response) {
  return response.headers.getSetCookie().find(value => value.includes(".session_token="));
}

function challengeCookie(response) {
  return { Cookie: response.headers.getSetCookie().find(value => value.includes(".two_factor=")).split(";")[0] };
}

function otpCode(key) {
  return createOTP(base32.decode(key)).totp();
}

function registrationBody(email) {
  return { email };
}

async function completeRegistration(token, password) {
  const response = await publicRequest("verify-email", { token });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  const { setupToken } = await response.json();
  assert.match(setupToken, /^[\w-]{43}$/);
  const completed = await publicRequest("set-registration-password", { token: setupToken, password, passwordConfirmation: password });
  assert.equal(completed.status, 200);
  assert.equal(completed.headers.get("set-cookie"), null);
}

async function registerAccount(email, password) {
  assert.equal((await publicRequest("register", { email })).status, 202);
  const token = verificationToken(takeTestAuthMail("verification").url);
  await completeRegistration(token, password);
  return token;
}

function setEnvironment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("auth mail is test-only and the production configuration requires HTTPS", t => {
  setEnvironment(t, {
    NODE_ENV: "production",
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: "http://127.0.0.1:3000",
  });
  assert.throws(getAuth, /canonical HTTPS origin/);
  assert.throws(() => takeTestAuthMail("verification"), /transport is unavailable/);
  return assert.rejects(sendAuthMail({
    kind: "verification", email, url: "https://example.test",
  }), /transport is unavailable/);
});

async function validateDisposableDatabase(admin) {
  const { rows: [settings] } = await admin.query(`
    SELECT current_setting('server_version_num')::int AS version,
      current_setting('listen_addresses') AS address,
      current_setting('password_encryption') AS encryption,
      current_setting('data_directory') AS directory
  `);
  assert.ok(settings.version >= 180006 && settings.version < 190000, "Requires stable PostgreSQL 18.6 or later 18.x");
  assert.equal(settings.address, "127.0.0.1");
  assert.equal(settings.encryption, "scram-sha-256");
  const cluster = await realpath(settings.directory);
  const fromTemp = relative(await realpath(tmpdir()), cluster);
  assert.ok(!isAbsolute(fromTemp));
  assert.match(fromTemp.split(sep)[0], /^renttruth-auth-integration-/);

  const { rows: rules } = await admin.query(`
    SELECT address, auth_method, error FROM pg_hba_file_rules WHERE type LIKE 'host%'
  `);
  assert.ok(rules.length && rules.every(row =>
    ["127.0.0.1", "::1"].includes(row.address) && row.auth_method === "scram-sha-256" && !row.error));
  assert.deepEqual((await admin.query(`
    SELECT datname FROM pg_database WHERE NOT datistemplate AND datname NOT IN ('postgres', current_database())
  `)).rows, []);
  assert.deepEqual((await admin.query(`
    SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('public', 'information_schema')
  `)).rows, []);
  assert.deepEqual((await admin.query(`
    SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace
  `)).rows, []);
}

test("PostgreSQL 18.6 auth migration, role isolation and Better Auth integration", {
  skip: integrationUrl ? false : "Set RENTTRUTH_TEST_AUTH_DATABASE_URL to a disposable loopback cluster",
}, async t => {
  const url = new URL(integrationUrl);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.search, "");
  assert.match(url.pathname, /^\/renttruth_test_auth_[a-f0-9]{8,32}$/);
  const admin = new Pool({ connectionString: url.href, max: 1 });
  t.after(() => admin.end());
  await validateDisposableDatabase(admin);

  await admin.query("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
  const migrations = (await readdir(migrationsDirectory)).filter(name => name.endsWith(".sql")).sort();
  const legacyReviewer = randomUUID();
  const legacyApplicant = randomUUID();
  const legacyCase = randomUUID();
  let previousRevision;
  const managementContract = () => admin.query(`
    SELECT p.proname,p.proowner,p.proacl::text,p.prosecdef,p.proconfig,
      CASE WHEN p.proname <> 'my_casework' THEN pg_get_functiondef(p.oid) END AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='rt_reviews' AND p.proname IN
      ('my_casework','decide_authority','submit_response','decide_response') ORDER BY p.proname
  `);
  for (const migration of migrations) {
    if (migration === "20261209000200_harden_residency_access.sql") {
      await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified")
        VALUES ($1,'',$1 || '@example.test',true),($2,'',$2 || '@example.test',true)`, [legacyReviewer, legacyApplicant]);
      await admin.query(`WITH building AS (
          INSERT INTO public.buildings(source_name,retrieved_at) VALUES ('synthetic migration fixture',now()) RETURNING id
        ), claim AS (
          INSERT INTO rt_residency.claims(account_id,building_id) SELECT $1,id FROM building RETURNING id
        ), legacy AS (
          INSERT INTO rt_residency.cases(id,claim_id,kind) SELECT $2,id,'initial' FROM claim RETURNING id
        ) INSERT INTO rt_access.residency_assignments SELECT id,$3 FROM legacy`, [legacyApplicant, legacyCase, legacyReviewer]);
    }
    if (migration === "20261209000700_persist_assignment_versions.sql") {
      assert.equal((await admin.query("SELECT FROM rt_access.residency_assignments WHERE case_id=$1", [legacyCase])).rowCount, 0);
      previousRevision = (await admin.query(`INSERT INTO rt_access.residency_assignments(case_id,user_id)
        VALUES ($1,$2) RETURNING revision`, [legacyCase, legacyReviewer])).rows[0].revision;
    }
    const managementMigration = migration === "20261209000900_project_management_request_outcome.sql";
    const previousContract = managementMigration ? (await managementContract()).rows : null;
    if (managementMigration) {
      await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
        VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [legacyApplicant]);
      for (const [bin, name, initial] of [
        ["1700096", "Synthetic declined legacy request", "revoked"],
        ["1700097", "Synthetic revoked legacy authority", "verified"],
      ]) {
        await admin.query(`WITH building AS (
          INSERT INTO public.buildings(source_name,retrieved_at) VALUES ('Synthetic legacy authority',now()) RETURNING id
        ), identifiers AS (
          INSERT INTO public.building_identifiers(building_id,identifier_type,identifier_value,source_name,retrieved_at,verified_at)
          SELECT id,'bin',$2,'Synthetic',now(),now() FROM building
        )
        INSERT INTO rt_reviews.management_authority(account_id,building_id,organization,status)
        SELECT $1,id,$3,$4 FROM building`, [legacyApplicant, bin, name, initial]);
      }
      await admin.query("UPDATE rt_reviews.management_authority SET status='revoked' WHERE account_id=$1", [legacyApplicant]);
    }
    const readLegacyAuthorities = () => admin.query("SELECT rt_reviews.my_casework($1)->'authorities' AS rows", [legacyApplicant]);
    const previousAuthorities = managementMigration ? (await readLegacyAuthorities()).rows[0].rows : null;
    await admin.query(await readFile(new URL(migration, migrationsDirectory), "utf8"));
    if (previousContract) {
      assert.equal(previousContract.length, 4);
      assert.deepEqual((await managementContract()).rows, previousContract);
      await assert.rejects(admin.query("SELECT rt_reviews.my_casework('missing-session')"), { code: "42501" });
      assert.deepEqual(previousAuthorities.map(item => item.status), ["revoked", "revoked"]);
      assert.deepEqual((await readLegacyAuthorities()).rows[0].rows,
        previousAuthorities.map((item, index) => ({ ...item, closedWithoutApproval: index === 0 })));
    }
  }
  assert.equal((await admin.query("SELECT revision FROM rt_residency.assignment_versions WHERE case_id=$1", [legacyCase])).rows[0].revision,
    previousRevision);
  await admin.query("DELETE FROM rt_access.residency_assignments WHERE case_id=$1", [legacyCase]);
  assert.notEqual((await admin.query("SELECT revision FROM rt_residency.assignment_versions WHERE case_id=$1", [legacyCase])).rows[0].revision,
    previousRevision);
  assert.equal((await admin.query("SELECT FROM rt_access.residency_assignments WHERE case_id=$1", [legacyCase])).rowCount, 0);
  assert.equal((await admin.query("SELECT FROM rt_access.residency_permissions WHERE user_id=$1", [legacyReviewer])).rowCount, 0);
  assert.equal((await admin.query("SELECT FROM rt_access.residency_audit WHERE action='unassign' AND case_id=$1", [legacyCase])).rowCount, 1);
  await admin.query("SELECT rt_access.purge_identity($1),rt_access.purge_identity($2)", [legacyReviewer, legacyApplicant]);

  const password = randomBytes(24).toString("hex");
  await admin.query(`
    CREATE ROLE auth_test_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
    GRANT renttruth_auth_runtime TO auth_test_login;
    CREATE ROLE catalog_test_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
    GRANT renttruth_catalog_reader TO catalog_test_login;
    CREATE ROLE session_janitor_test_login LOGIN PASSWORD '${password}';
    GRANT renttruth_session_janitor TO session_janitor_test_login;
    CREATE ROLE monitor_probe_test_login LOGIN PASSWORD '${password}';
    GRANT renttruth_monitor_probe TO monitor_probe_test_login;
    CREATE ROLE backup_reporter_test_login LOGIN PASSWORD '${password}';
    GRANT renttruth_backup_reporter TO backup_reporter_test_login;
  `);
  const loginUrl = role => {
    const login = new URL(url);
    login.username = role;
    login.password = password;
    return login.href;
  };
  setEnvironment(t, {
    RENTTRUTH_AUTH_DATABASE_URL: loginUrl("auth_test_login"),
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    BETTER_AUTH_URL: origin,
    NODE_ENV: "test",
  });
  const runtime = createAuthPostgresPool();
  t.after(() => runtime.end());
  async function pinQuota(key, count) {
    // Remove dependence on where the machine clock falls in the five-minute window.
    const result = await runtime.query(`
      UPDATE "rateLimit" SET count = $2, "lastRequest" =
       (floor(extract(epoch FROM clock_timestamp()) / 300)::bigint + 1) * 300000
      WHERE key = $1`, [key, count]);
    assert.equal(result.rowCount, 1);
  }
  // The application derives one key per purpose with HKDF (src/lib/server/auth-keys.ts); "registration-email" is the address purpose.
  function quotaHash(value) {
    const split = value.indexOf(":");
    const purpose = value.slice(0, split);
    return purposeDigest(process.env.BETTER_AUTH_SECRET, purpose === "registration-email" ? "address-email" : purpose, value.slice(split + 1));
  }
  const catalog = new Client({ connectionString: loginUrl("catalog_test_login") });
  await catalog.connect();
  t.after(() => catalog.end());

  const { rows: [role] } = await runtime.query(`
    SELECT current_schema() AS schema, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication,
      has_schema_privilege(current_user, 'rt_auth', 'CREATE') AS "canCreate",
      (SELECT count(*)::int FROM pg_class WHERE relowner = pg_roles.oid) AS "ownedRelations"
    FROM pg_roles WHERE rolname = current_user
  `);
  assert.deepEqual(role, {
    schema: "rt_auth", rolbypassrls: false, rolsuper: false, rolcreaterole: false,
    rolcreatedb: false, rolreplication: false, canCreate: false, ownedRelations: 0,
  });
  assert.deepEqual((await admin.query(`
    SELECT rolname, rolcanlogin, rolpassword LIKE 'SCRAM-SHA-256$%' AS scram
    FROM pg_authid WHERE rolname IN ('auth_test_login', 'renttruth_auth_runtime') ORDER BY rolname
  `)).rows, [
    { rolname: "auth_test_login", rolcanlogin: true, scram: true },
    { rolname: "renttruth_auth_runtime", rolcanlogin: false, scram: null },
  ]);
  for (const sql of [
    'ALTER TABLE rt_auth."user" ADD COLUMN forbidden text',
    "TRUNCATE rt_auth.verification",
    "SELECT * FROM public.buildings",
    "SELECT * FROM public.catalog_public_building_profiles",
    "UPDATE public.buildings SET published_at = now()",
    "SELECT * FROM catalog_import.import_runs",
    "SELECT * FROM catalog_import.publication_plan_rows",
    "SELECT * FROM catalog_import.publication_batch_receipts",
  ]) await assert.rejects(runtime.query(sql), { code: "42501" });

  await catalog.query("SELECT * FROM public.catalog_public_building_profiles");
  for (const table of ['"user"', "session", "account", "verification", '"twoFactor"', '"rateLimit"']) {
    await assert.rejects(catalog.query(`SELECT * FROM rt_auth.${table}`), { code: "42501" });
  }

  const migrationPlan = await getMigrations(authOptions(admin));
  assert.deepEqual(migrationPlan.toBeCreated, []);
  assert.deepEqual(migrationPlan.toBeAdded, []);
  assert.deepEqual(migrationPlan.toBeAddedIndexes, []);
  assert.deepEqual(migrationPlan.schemaProblems, []);

  const auth = betterAuth(authOptions(runtime));
  const passwordBody = { email, password };
  const signUp = () => auth.api.signUpEmail({ body: { ...passwordBody, name: "" } });
  const signIn = () => auth.api.signInEmail({ body: passwordBody });
  process.env.NODE_ENV = "production";
  await assert.rejects(signUp, { statusCode: 503 });
  assert.equal((await runtime.query('SELECT count(*)::int AS count FROM "user"')).rows[0].count, 0);
  process.env.NODE_ENV = "test";

  assert.equal((await publicRequest("register", { email })).status, 202);
  const message = takeTestAuthMail("verification");
  assert.equal(message.email, email);
  await assert.rejects(signIn, { statusCode: 401 });
  await completeRegistration(verificationToken(message.url), password);
  t.after(async () => { await Promise.all([getAuthPostgresPool().end(), getAuthLockPool().end()]); });
  const signedIn = await auth.api.signInEmail({ body: passwordBody, asResponse: true });
  assert.match(signedIn.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Lax/i);
  assert.equal((await runtime.query('SELECT count(*)::int AS count FROM session')).rows[0].count, 1);

  await auth.api.requestPasswordReset({ body: { email, redirectTo: origin + "/reset" } });
  const reset = takeTestAuthMail("password-reset");
  const token = verificationToken(reset.url);
  await auth.api.resetPassword({ body: { token, newPassword: randomBytes(24).toString("hex") } });
  assert.equal((await runtime.query('SELECT count(*)::int AS count FROM session')).rows[0].count, 0);

  await t.test("registration rejects cross-origin, native endpoints and invalid input", async () => {
    assert.equal((await publicRequest("register", registrationBody(email), {
      Origin: "https://foreign.example.test",
    })).status, 403);
    assert.equal((await publicRequest("register", registrationBody(email), {
      "Sec-Fetch-Site": "cross-site",
    })).status, 403);
    assert.equal((await publicRequest("sign-in/email", { email, password })).status, 404);
    assert.equal((await publicRequest("request-password-reset", { email })).status, 404);
    assert.equal((await publicRequest("register", { ...registrationBody(email), name: "Unexpected" })).status, 400);
    for (const fields of [
      { review: "https://example.test/" },
      { review: "//example.test" },
      { review: ["1000099"] },
      { review: "1000099", residency: "1000098" },
      { returnTo: "/account/reviews/1000099" },
    ]) {
      assert.equal((await publicRequest("register", { ...registrationBody(email), ...fields })).status, 400);
    }
    assert.equal((await publicRequest("register", { email, password: "short" })).status, 400);
    assert.equal((await publicRequest("register", { email: "x".repeat(4096) })).status, 400);
    process.env.NODE_ENV = "production";
    try {
      assert.equal((await publicRequest("register", registrationBody("closed@example.test"))).status, 503);
    } finally {
      process.env.NODE_ENV = "test";
    }
  });

  await t.test("parallel sign-up and forwarded-header changes cannot exceed the address budget", async () => {
    const address = "parallel@example.test";
    const responses = await Promise.all(Array.from({ length: 8 }, (_, index) => {
      const value = index % 2 ? address.toUpperCase() : address;
      return publicRequest("register", registrationBody(value), {
        "X-Forwarded-For": `192.0.2.${index + 1}`,
        "X-Real-IP": `198.51.100.${index + 1}`,
      });
    }));
    const messages = await Promise.all(responses.map(async response => {
      assert.equal(response.status, 202);
      assert.equal(response.headers.get("set-cookie"), null);
      const body = await response.json();
      assert.deepEqual(Object.keys(body), ["message"]);
      return body.message;
    }));
    assert.equal(new Set(messages).size, 1);
    assert.equal((await runtime.query('SELECT count(*)::int AS count FROM "user" WHERE email = $1', [address])).rows[0].count, 0);
    assert.equal((await runtime.query(`SELECT count FROM "rateLimit" WHERE key = $1`, [`registration:email:${quotaHash("registration-email:" + address)}`])).rows[0].count, 3);
    assert.equal((await runtime.query('SELECT count(*)::int AS count FROM session')).rows[0].count, 0);
    assert.ok(takeTestAuthMail("verification"));
    assert.equal((await publicRequest("resend-verification", { email: address })).status, 202);
    assert.equal(takeTestAuthMail("verification"), undefined);
  });

  await t.test("verification resend, invalid and expired links, and repeat confirmation", async () => {
    const address = "confirm@example.test";
    assert.equal((await publicRequest("register", registrationBody(address))).status, 202);
    takeTestAuthMail("verification");
    assert.equal((await publicRequest("resend-verification", { email: address })).status, 202);
    const link = takeTestAuthMail("verification").url;
    assert.equal(new URL(link).search, "");
    const token = verificationToken(link);
    const legacyPassword = password + "-legacy";
    await auth.api.signUpEmail({ body: { email: address, password: legacyPassword, name: "" } });
    const legacyToken = verificationToken(takeTestAuthMail("verification").url);
    assert.equal((await publicRequest("verify-email", { token: legacyToken })).status, 400);
    await assert.rejects(auth.api.verifyEmail({ query: { token: legacyToken } }), { statusCode: 404 });
    assert.equal((await publicRequest("set-registration-password", {
      token, password, passwordConfirmation: password,
    })).status, 400);
    const confirmations = await Promise.all([0, 1].map(() => publicRequest("verify-email", { token })));
    assert.deepEqual(confirmations.map(response => response.status).sort(), [200, 400]);
    const { setupToken } = await confirmations.find(response => response.ok).json();
    assert.equal((await publicRequest("sign-in", { email: address, password: legacyPassword })).status, 401);
    const finish = () => publicRequest("set-registration-password", { token: setupToken, password, passwordConfirmation: password });
    const completions = await Promise.all([finish(), finish()]);
    assert.deepEqual(completions.map(response => response.status).sort(), [200, 400]);
    assert.equal((await publicRequest("sign-in", { email: address, password: legacyPassword })).status, 401);
    const login = await publicRequest("sign-in", { email: address, password });
    assert.equal(login.status, 200);
    await publicRequest("sign-out", {}, { Cookie: sessionCookie(login).split(";")[0] });

    const expiredAddress = "expired@example.test";
    await auth.api.signUpEmail({ body: { email: expiredAddress, password, name: "" } });
    takeTestAuthMail("verification");
    assert.equal((await publicRequest("register", { email: expiredAddress })).status, 202);
    const expiredToken = verificationToken(takeTestAuthMail("verification").url);
    await runtime.query(`UPDATE verification SET "expiresAt" = now() - interval '1 second'
      WHERE value = $1 AND identifier LIKE 'registration:email:%'`, [expiredAddress]);
    const response = await publicRequest("verify-email", { token: expiredToken });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /expired/);
  });

  await t.test("timing smoke test compares known and unknown addresses", async () => {
    const timings = [];
    for (let index = 0; index < 8; index++) {
      const known = `known-${index}@example.test`;
      const unknown = `unknown-${index}@example.test`;
      await auth.api.signUpEmail({ body: { email: known, password, name: "" } });
      takeTestAuthMail("verification");
      await runtime.query('UPDATE "user" SET "emailVerified"=true WHERE email=$1', [known]);
      const samples = {};
      for (const address of index % 2 ? [known, unknown] : [unknown, known]) {
        const start = performance.now();
        const response = await publicRequest("register", registrationBody(address));
        samples[address] = performance.now() - start;
        assert.equal(response.status, 202);
        assert.ok(samples[address] >= 735);
        assert.deepEqual(Object.keys(await response.json()), ["message"]);
      }
      timings.push(samples[known] - samples[unknown]);
    }
    timings.sort((a, b) => a - b);
    assert.ok(Math.abs((timings[3] + timings[4]) / 2) < 75, "Median paired difference exceeds 75 ms");
    t.diagnostic(`Median paired sign-up timing difference: ${((timings[3] + timings[4]) / 2).toFixed(1)} ms`);
    const resendTimings = [];
    for (let index = 0; index < 4; index++) {
      const known = `known-${index}@example.test`;
      const unknown = `missing-${index}@example.test`;
      const addresses = index % 2 ? [known, unknown] : [unknown, known];
      const measurements = [];
      for (const address of addresses) {
        const start = performance.now();
        const response = await publicRequest("resend-verification", { email: address });
        measurements.push(performance.now() - start);
        assert.equal(response.status, 202);
        assert.deepEqual(Object.keys(await response.json()), ["message"]);
      }
      resendTimings.push((measurements[0] - measurements[1]) * (index % 2 ? 1 : -1));
    }
    resendTimings.sort((a, b) => a - b);
    const median = (resendTimings[1] + resendTimings[2]) / 2;
    assert.ok(Math.abs(median) < 75, "Median paired resend difference exceeds 75 ms");
    t.diagnostic(`Median paired resend timing difference: ${median.toFixed(1)} ms`);
  });

  await t.test("seven-day cleanup preserves verified and recent users", async () => {
    await runtime.query(`UPDATE "user" SET "createdAt" = now() - interval '8 days' WHERE email IN ($1, $2)`,
      ["confirm@example.test", "expired@example.test"]);
    const cleanup = await readFile(new URL("../scripts/auth/cleanup.sql", import.meta.url), "utf8");
    await runtime.query(`
      INSERT INTO session (id, token, "updatedAt", "expiresAt", "userId")
      SELECT 'retention-' || days, 'retention-' || days, now(), now() - days * interval '1 day', id
      FROM "user" CROSS JOIN (VALUES (8), (5), (-1)) AS age(days) WHERE email = $1
    `, ["confirm@example.test"]);
    const janitor = new Client({ connectionString: loginUrl("session_janitor_test_login") });
    await janitor.connect();
    try {
      await assert.rejects(janitor.query('SELECT * FROM rt_auth.session'), { code: "42501" });
      await janitor.query(await readFile(new URL("../scripts/auth/cleanup-sessions.sql", import.meta.url), "utf8"));
      assert.equal((await admin.query("SELECT state FROM rt_monitor.observations WHERE component='session_cleanup'")).rows[0].state, "healthy");
    } finally {
      await janitor.end();
    }
    await runtime.query(cleanup);
    const retained = await runtime.query("SELECT id FROM session WHERE id LIKE 'retention-%' ORDER BY id");
    assert.deepEqual(retained.rows.map(row => row.id), ["retention--1", "retention-5"]);
    await runtime.query("DELETE FROM session WHERE id LIKE 'retention-%'");
    const result = await runtime.query(`SELECT email FROM "user" WHERE email IN ($1, $2, $3) ORDER BY email`,
      ["confirm@example.test", "expired@example.test", "parallel@example.test"]);
    assert.deepEqual(result.rows.map(row => row.email), ["confirm@example.test"]);
  });

  await t.test("sign-in, sliding sessions, CSRF and logout through the public allowlist", async () => {
    const address = "signin@example.test";
    const credentials = { email: address, password };
    assert.equal((await publicRequest("register", { email: address })).status, 202);
    const verification = verificationToken(takeTestAuthMail("verification").url);
    const start = performance.now();
    const unverified = await publicRequest("sign-in", credentials);
    assert.ok(performance.now() - start >= 735);
    const missing = await publicRequest("sign-in", { email: "no-signin@example.test", password });
    assert.equal(unverified.status, 401);
    assert.equal(missing.status, 401);
    const rejected = await missing.json();
    assert.deepEqual(await unverified.json(), rejected);
    assert.equal(unverified.headers.get("set-cookie"), null);
    await completeRegistration(verification, password);
    const wrong = await publicRequest("sign-in", { ...credentials, password: password + "bad" });
    assert.equal(wrong.status, 401);
    assert.deepEqual(await wrong.json(), rejected);
    assert.equal(wrong.headers.get("set-cookie"), null);
    assert.equal((await publicRequest("sign-in", credentials, { Origin: "https://other.example.test" })).status, 403);
    assert.equal((await publicRequest("sign-in", { ...credentials, callbackURL: "https://other.example.test" })).status, 400);
    const login = await publicRequest("sign-in", credentials);
    assert.equal(login.status, 200);
    assert.equal(login.headers.get("location"), null);
    assert.deepEqual(await login.json(), { message: "Signed in.", signedIn: true });
    const cookie = sessionCookie(login);
    for (const flags of [/HttpOnly/i, /Secure/i, /SameSite=Lax/i, /Max-Age=604800/i, /Path=\//i]) assert.match(cookie, flags);
    assert.doesNotMatch(cookie, /;\s*Domain=/i);
    const headers = { Cookie: cookie.split(";")[0] };
    assert.equal((await publicRequest("sign-out", {}, { ...headers, Origin: "https://other.example.test" })).status, 403);
    await runtime.query(`UPDATE session SET "updatedAt"=now()-interval '25 hours', "expiresAt"=now()+interval '5 days'
      WHERE "userId"=(SELECT id FROM "user" WHERE email=$1)`, [address]);
    const refreshed = await publicRequest("session-status", {}, headers);
    assert.deepEqual(await refreshed.json(), { message: "Signed in.", signedIn: true });
    assert.match(sessionCookie(refreshed), /Max-Age=604800/i);
    const expiration = await runtime.query(`SELECT "expiresAt" > now()+interval '6 days 23 hours' AS extended
      FROM session WHERE "userId"=(SELECT id FROM "user" WHERE email=$1)`, [address]);
    assert.equal(expiration.rows[0].extended, true);
    const logout = await publicRequest("sign-out", {}, headers);
    assert.equal(logout.status, 200);
    assert.match(sessionCookie(logout), /Max-Age=0/i);
    assert.equal((await (await publicRequest("session-status", {}, headers)).json()).signedIn, false);

    await pinQuota(`account:sign-in:${quotaHash("registration-email:" + address)}`, 27); // per-account ceiling is 30 per window
    const guesses = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      publicRequest("sign-in", { ...credentials, password: password + "bad" },
        { "X-Forwarded-For": `192.0.2.${index + 1}`, "X-Real-IP": `198.51.100.${index + 1}` })));
    assert.deepEqual(guesses.map(response => response.status).sort(), [401, 401, 401, 429, 429, 429]);
  });

  await t.test("password recovery is neutral, expires, and consumes a token once while revoking sessions", async () => {
    const address = "recovery@example.test";
    const credentials = { email: address, password };
    process.env.NODE_ENV = "production";
    try {
      assert.equal((await publicRequest("forgot-password", { email: address })).status, 503);
    } finally {
      process.env.NODE_ENV = "test";
    }
    await registerAccount(address, password);
    const first = sessionCookie(await publicRequest("sign-in", credentials)).split(";")[0];
    const second = sessionCookie(await publicRequest("sign-in", credentials)).split(";")[0];
    const unknownStart = performance.now();
    const missing = await publicRequest("forgot-password", { email: "missing-recovery@example.test" });
    assert.ok(performance.now() - unknownStart >= 735);
    assert.equal(takeTestAuthMail("password-reset"), undefined);
    assert.equal((await publicRequest("forgot-password", { email: address, redirectTo: "https://other.example.test" })).status, 400);
    assert.equal((await publicRequest("forgot-password", { email: address }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
    const knownStart = performance.now();
    const recovery = await publicRequest("forgot-password", { email: address });
    assert.ok(performance.now() - knownStart >= 735);
    assert.equal(recovery.status, 202);
    assert.equal(missing.status, 202);
    assert.deepEqual(await recovery.json(), await missing.json());
    const expired = new URL(takeTestAuthMail("password-reset").url);
    assert.equal(expired.origin, origin);
    assert.equal(expired.pathname, "/reset-password");
    assert.equal(expired.search, "");
    const lifetime = await runtime.query(`SELECT "expiresAt" > now()+interval '29 minutes' AND
       "expiresAt" < now()+interval '31 minutes' AS valid FROM verification
       WHERE value=(SELECT id FROM "user" WHERE email=$1)`, [address]);
    assert.equal(lifetime.rows[0].valid, true);
    await runtime.query(`UPDATE verification SET "expiresAt"=now()-interval '1 second'
      WHERE value=(SELECT id FROM "user" WHERE email=$1)`, [address]);
    const newPassword = randomBytes(24).toString("hex");
    const resetBody = { password: newPassword, passwordConfirmation: newPassword };
    assert.equal((await publicRequest("reset-password", { ...resetBody, token: verificationToken(expired.href) })).status, 400);
    assert.equal((await publicRequest("forgot-password", { email: address })).status, 202);
    const token = verificationToken(takeTestAuthMail("password-reset").url);
    const reset = () => publicRequest("reset-password", { ...resetBody, token });
    assert.equal((await publicRequest("reset-password", { ...resetBody, token }, { Origin: "https://other.example.test" })).status, 403);
    const outcomes = await Promise.all([reset(), reset()]);
    assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 400]);
    assert.equal((await reset()).status, 400);
    for (const Cookie of [first, second]) {
      assert.equal((await (await publicRequest("session-status", {}, { Cookie })).json()).signedIn, false);
    }
    assert.equal((await publicRequest("sign-in", credentials)).status, 401);
    assert.equal((await publicRequest("sign-in", { email: address, password: newPassword })).status, 200);
    const parallel = await Promise.all(Array.from({ length: 4 }, (_, index) =>
      publicRequest("forgot-password", { email: address }, { "X-Forwarded-For": `192.0.2.${index + 1}` })));
    assert.ok(parallel.every(response => response.status === 202));
    const budget = await runtime.query(`SELECT max(count)::int AS count FROM "rateLimit" WHERE key LIKE 'account:forgot-email:%'`);
    assert.equal(budget.rows[0].count, 3);
    takeTestAuthMail("password-reset");
  });

  await t.test("private account projects owned sessions and rejects foreign, revoked and cross-site requests", async () => {
    const owner = "account-owner@example.test";
    const stranger = "account-stranger@example.test";
    for (const address of [owner, stranger]) {
      await registerAccount(address, password);
    }
    async function signIn(address, userAgent, pwd = password) {
      const result = await publicRequest("sign-in", { email: address, password: pwd }, { "User-Agent": userAgent });
      assert.equal(result.status, 200);
      return { Cookie: sessionCookie(result).split(";")[0] };
    }

    const current = await signIn(owner, "Chrome/123.0 very-private-user-agent");
    const other = await signIn(owner, "Firefox/123.0");
    const external = await signIn(stranger, "Safari/123.0");
    assert.equal((await publicRequest("account-details", {})).status, 401);
    assert.equal((await publicRequest("list-sessions", {}, current)).status, 404);
    assert.equal((await publicRequest("revoke-session", { token: "opaque" }, current)).status, 404);
    assert.equal((await publicRequest("account-details", {}, { ...current, Origin: "https://other.example.test" })).status, 403);

    await runtime.query(`UPDATE session SET "createdAt" = now() - interval '2 days',
      "lastSeenAt" = now() - interval '1 day', "ipAddress" = '192.0.2.123'
      WHERE "userId" = (SELECT id FROM "user" WHERE email = $1)`, [owner]);
    const response = await publicRequest("account-details", {}, current);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const snapshot = (await response.json()).account;
    assert.deepEqual(Object.keys(snapshot).sort(), ["createdAt", "email", "emailVerified", "role", "sessions", "twoFactorEnabled"]);
    assert.equal(snapshot.role, "user");
    assert.equal(snapshot.email, owner);
    assert.equal(snapshot.emailVerified, true);
    assert.equal(snapshot.sessions.length, 2);
    for (const session of snapshot.sessions) {
      assert.deepEqual(Object.keys(session).sort(), ["browser", "current", "handle", "lastActivity"]);
      assert.match(session.handle, /^[a-f0-9]{64}$/);
    }
    assert.equal(snapshot.sessions[0].current, true);
    assert.equal(snapshot.sessions[0].browser, "Chrome");
    assert.ok(Date.now() - Date.parse(snapshot.sessions[0].lastActivity) < 60_000);
    assert.doesNotMatch(JSON.stringify(snapshot), /very-private-user-agent|192\.0\.2\.123/);
    const externalDetails = (await (await publicRequest("account-details", {}, external)).json()).account;
    const foreign = await publicRequest("end-session", { handle: externalDetails.sessions[0].handle }, current);
    assert.equal(foreign.status, 404);
    assert.equal((await publicRequest("account-details", {}, external)).status, 200);
    const target = { handle: snapshot.sessions[1].handle };
    const ended = await Promise.all([publicRequest("end-session", target, current), publicRequest("end-session", target, current)]);
    assert.deepEqual(ended.map(result => result.status).sort(), [200, 404]);
    assert.equal((await publicRequest("account-details", {}, other)).status, 401);

    const another = await signIn(owner, "Edge");
    assert.equal((await publicRequest("end-other-sessions", {}, current)).status, 200);
    assert.equal((await publicRequest("account-details", {}, another)).status, 401);
    assert.equal((await publicRequest("account-details", {}, current)).status, 200);

    const changeTarget = await signIn(owner, "Firefox");
    const newPassword = randomBytes(24).toString("hex");
    const change = { currentPassword: password, password: newPassword, passwordConfirmation: newPassword };
    assert.equal((await publicRequest("change-password", change, {
      ...current, "Sec-Fetch-Site": "cross-site",
    })).status, 403);
    assert.equal((await publicRequest("change-password", { ...change, currentPassword: password + "incorrect" }, current)).status, 400);
    assert.equal((await publicRequest("account-details", {}, changeTarget)).status, 200);
    const changes = await Promise.all([publicRequest("change-password", change, current), publicRequest("change-password", change, changeTarget)]);
    assert.deepEqual(changes.map(result => result.status).sort(), [200, 401]);
    const rotated = changes.find(result => result.status === 200);
    assert.deepEqual(Object.keys(await rotated.json()).sort(), ["message", "signedIn"]);
    const updated = { Cookie: sessionCookie(rotated).split(";")[0] };
    for (const old of [current, changeTarget]) assert.equal((await publicRequest("account-details", {}, old)).status, 401);
    assert.equal((await publicRequest("sign-in", { email: owner, password })).status, 401);
    const anotherDevice = await signIn(owner, "Safari", newPassword);
    const ownerId = (await runtime.query('SELECT id FROM "user" WHERE email=$1', [owner])).rows[0].id;
    await pinQuota(`account:private:password:${quotaHash("account-quota:" + ownerId)}`, 3);
    const throttled = await Promise.all(Array.from({ length: 4 }, () => publicRequest("change-password", {
      ...change, currentPassword: password + "incorrect",
    }, updated)));
    assert.deepEqual(throttled.map(result => result.status).sort(), [400, 400, 429, 429]);
    const all = await publicRequest("end-all-sessions", {}, updated);
    assert.equal(all.status, 200);
    assert.match(sessionCookie(all), /Max-Age=0/i);
    assert.equal((await publicRequest("account-details", {}, updated)).status, 401);
    assert.equal((await publicRequest("account-details", {}, anotherDevice)).status, 401);
    assert.equal((await publicRequest("account-details", {}, external)).status, 200);
  });

  const operatorPassword = randomBytes(24).toString("hex");
  await admin.query(`CREATE ROLE auth_test_access_operator LOGIN NOBYPASSRLS PASSWORD '${operatorPassword}';
    GRANT renttruth_access_operator TO auth_test_access_operator;`);
  const operatorUrl = new URL(url);
  operatorUrl.username = "auth_test_access_operator";
  operatorUrl.password = operatorPassword;
  const operator = new Pool({ connectionString: operatorUrl.href, max: 2 });
  t.after(() => operator.end());
  const changeAccess = (operation, address, role = null) =>
    operator.query("SELECT rt_access.operator_change($1, $2, $3)", [operation, address, role]);
  const cli = (...args) => promisify(execFile)(process.execPath, ["scripts/auth/access.mjs", ...args], {
    env: { ...process.env, RENTTRUTH_ACCESS_OPERATOR_DATABASE_URL: operatorUrl.href },
  });

  await t.test("privilege isolation, mandatory staff TOTP, one-use backup codes, expiry and operator recovery", async () => {
    async function enroll(address) {
      const credentials = { email: address, password };
      await registerAccount(address, password);
      const login = await publicRequest("sign-in", credentials);
      assert.equal(login.status, 200);
      const cookie = { Cookie: sessionCookie(login).split(";")[0] };
      const setup = await publicRequest("totp-setup", { password }, cookie);
      assert.equal(setup.status, 200);
      const details = (await setup.json()).totp;
      const key = new URL(details.uri).searchParams.get("secret");
      const enabled = await publicRequest("totp-enable", { code: await otpCode(key) }, cookie);
      assert.equal(enabled.status, 200);
      assert.equal((await publicRequest("account-details", {}, cookie)).status, 401);
      return { address, key, backup: details.backupCodes[0], credentials };
    }
    async function begin(subject, pwd = password) {
      const first = await publicRequest("sign-in", { email: subject.address, password: pwd });
      assert.equal(first.status, 202);
      assert.equal((await first.json()).secondFactorRequired, true);
      return challengeCookie(first);
    }
    async function verify(subject, pending) {
      const finish = await publicRequest("sign-in-totp", { code: await otpCode(subject.key) }, pending);
      assert.equal(finish.status, 200);
      assert.deepEqual(await finish.json(), { message: "Signed in.", signedIn: true });
      return { Cookie: sessionCookie(finish).split(";")[0] };
    }

    const staff = await enroll("staff-admin@example.test");
    const optional = await enroll("optional-factor@example.test");
    await assert.rejects(runtime.query("UPDATE rt_access.principals SET role = 'admin'"), { code: "42501" });
    await assert.rejects(runtime.query("SELECT rt_access.operator_change('bootstrap-admin', $1, NULL)", [staff.address]), { code: "42501" });
    await assert.rejects(operator.query('SELECT * FROM rt_auth."twoFactor"'), { code: "42501" });
    await assert.rejects(runtime.query("SELECT * FROM rt_access.security_events"), { code: "42501" });
    await assert.rejects(runtime.query("SELECT * FROM rt_access.residency_assignments"), { code: "42501" });
    await assert.rejects(changeAccess("set-role", "resident@example.test", "moderator"), { code: "22023" });
    assert.equal((await publicRequest("register", { ...registrationBody("role-attempt@example.test"), role: "admin" })).status, 400);

    const pending = await begin(optional);
    const attempts = await Promise.all(Array.from({ length: 2 }, () =>
      publicRequest("sign-in-backup", { code: optional.backup }, pending)));
    assert.deepEqual(attempts.map(response => response.status).sort(), [200, 401]);
    const optionalCookie = { Cookie: sessionCookie(attempts.find(response => response.status === 200)).split(";")[0] };
    assert.equal((await publicRequest("staff-security-events", {}, optionalCookie)).status, 403);
    const later = await begin(optional);
    assert.equal((await publicRequest("sign-in-backup", { code: optional.backup }, later)).status, 401);

    const staffBefore = await verify(staff, await begin(staff));
    const staleChallenge = await begin(staff);
    const firstAdministrator = await cli("bootstrap-admin", staff.address);
    assert.match(firstAdministrator.stdout, /operation completed/);
    await assert.rejects(changeAccess("bootstrap-admin", optional.address), { code: "22023" });
    assert.equal((await publicRequest("account-details", {}, staffBefore)).status, 401);
    assert.equal((await publicRequest("sign-in-totp", { code: await otpCode(staff.key) }, staleChallenge)).status, 401);

    const moderatorChanges = await Promise.all([
      changeAccess("set-role", optional.address, "moderator"),
      changeAccess("set-role", optional.address, "moderator"),
    ]);
    assert.equal(moderatorChanges.length, 2);
    assert.equal((await admin.query(`SELECT count(*)::int AS count FROM rt_access.security_events e
      JOIN rt_auth."user" u ON u.id=e.target_user_id WHERE u.email=$1 AND e.action='set-role'`, [optional.address])).rows[0].count, 1);
    assert.equal((await publicRequest("account-details", {}, optionalCookie)).status, 401);
    assert.equal((await publicRequest("sign-in-totp", { code: await otpCode(optional.key) }, later)).status, 401);
    const moderator = await verify(optional, await begin(optional));
    assert.equal((await publicRequest("staff-security-events", {}, moderator)).status, 403);
    await cli("block", optional.address);
    assert.equal((await publicRequest("account-details", {}, moderator)).status, 401);
    assert.equal((await publicRequest("sign-in", optional.credentials)).status, 401);

    const adminPending = await begin(staff);
    assert.equal((await publicRequest("account-details", {}, adminPending)).status, 401);
    assert.equal((await publicRequest("two-factor/verify-totp", { code: await otpCode(staff.key) }, adminPending)).status, 404);
    assert.equal((await publicRequest("sign-in-totp", { code: await otpCode(staff.key), trustDevice: true }, adminPending)).status, 400);
    assert.equal((await publicRequest("sign-in-backup", { code: staff.backup }, adminPending)).status, 401);
    const staffCookie = await verify(staff, adminPending);
    const lastAdmin = await publicRequest("delete-account", {
      confirmation: "DELETE", password, code: await otpCode(staff.key),
    }, staffCookie);
    assert.equal(lastAdmin.status, 409);
    await assert.rejects(changeAccess("block", staff.address), { code: "RT001" });
    await assert.rejects(changeAccess("set-role", staff.address, "user"), { code: "RT001" });
    assert.equal((await publicRequest("account-details", {}, staffCookie)).status, 200);
    assert.equal((await publicRequest("staff-security-events", {}, staffCookie)).status, 403);
    assert.equal((await publicRequest("totp-disable", { password, code: await otpCode(staff.key) }, staffCookie)).status, 403);
    assert.equal((await publicRequest("staff-reauth", { password, code: await otpCode(staff.key) }, staffCookie)).status, 200);
    const audit = await publicRequest("staff-security-events", {}, staffCookie);
    assert.equal(audit.status, 200);
    assert.match(audit.headers.get("cache-control"), /no-store/);
    const auditBody = await audit.json();
    assert.ok(auditBody.remainingMs > 0 && auditBody.remainingMs <= 300_000);
    assert.deepEqual(Object.keys(auditBody.events[0]).sort(), ["action", "actor_source", "occurred_at"]);
    await admin.query(`UPDATE rt_access.session_assurance a SET reauth_at=now()-interval '6 minutes'
      FROM rt_auth.session s JOIN rt_auth."user" u ON u.id=s."userId"
      WHERE a.session_id=s.id AND u.email=$1`, [staff.address]);
    const expiredAudit = await publicRequest("staff-security-events", {}, staffCookie);
    assert.equal(expiredAudit.status, 403);
    const expiredBody = await expiredAudit.json();
    assert.equal(expiredBody.reauthRequired, true);
    assert.equal(Object.hasOwn(expiredBody, "events"), false);
    const ttl = await admin.query(`SELECT extract(epoch FROM s."expiresAt"-s."createdAt")::int AS ttl
      FROM rt_auth.session s JOIN rt_auth."user" u ON u.id=s."userId" WHERE u.email=$1`, [staff.address]);
    assert.equal(ttl.rows[0].ttl, 28800);
    await admin.query(`UPDATE rt_auth.session SET "createdAt"=now()-interval '7 hours 59 minutes'
      WHERE "userId"=(SELECT id FROM rt_auth."user" WHERE email=$1)`, [staff.address]);
    assert.equal((await publicRequest("account-details", {}, staffCookie)).status, 200);
    await admin.query(`UPDATE rt_auth.session SET "createdAt"=now()-interval '8 hours 1 second'
      WHERE "userId"=(SELECT id FROM rt_auth."user" WHERE email=$1)`, [staff.address]);
    assert.equal((await publicRequest("staff-security-events", {}, staffCookie)).status, 401);

    const priorPasswordChallenge = await begin(staff);
    const recovery = await publicRequest("forgot-password", { email: staff.address });
    assert.equal(recovery.status, 202);
    const token = verificationToken(takeTestAuthMail("password-reset").url);
    const newPassword = randomBytes(24).toString("hex");
    assert.equal((await publicRequest("reset-password", { token, password: newPassword, passwordConfirmation: newPassword })).status, 200);
    assert.equal((await publicRequest("sign-in-totp", { code: await otpCode(staff.key) }, priorPasswordChallenge)).status, 401);
    const newChallenge = await begin(staff, newPassword);
    assert.equal((await publicRequest("account-details", {}, newChallenge)).status, 401);
    await cli("unblock", optional.address);
    await changeAccess("set-role", optional.address, "admin");
    await cli("recover-staff", staff.address);
    assert.equal((await publicRequest("sign-in-totp", { code: await otpCode(staff.key) }, newChallenge)).status, 401);
    const recovered = await admin.query(`
      SELECT p.role, p.status, u."twoFactorEnabled" FROM rt_access.principals p
      JOIN rt_auth."user" u ON u.id = p.user_id WHERE u.email = $1`, [staff.address]);
    assert.deepEqual(recovered.rows[0], { role: "user", status: "blocked", twoFactorEnabled: false });
    await cli("unblock", staff.address);
    const restored = await admin.query(`
      SELECT p.role, p.status FROM rt_access.principals p JOIN rt_auth."user" u ON u.id=p.user_id
      WHERE u.email=$1`, [staff.address]);
    assert.deepEqual(restored.rows[0], { role: "user", status: "active" });

    const voluntary = await enroll("voluntary-factor@example.test");
    const voluntaryCookie = await verify(voluntary, await begin(voluntary));
    const disabled = await publicRequest("totp-disable", { password, code: await otpCode(voluntary.key) }, voluntaryCookie);
    assert.equal(disabled.status, 200);
    assert.equal((await publicRequest("account-details", {}, voluntaryCookie)).status, 401);
    assert.equal((await publicRequest("sign-in", voluntary.credentials)).status, 200);

    const departing = await enroll("departing-moderator@example.test");
    const departingId = (await admin.query('SELECT id FROM rt_auth."user" WHERE email=$1', [departing.address])).rows[0].id;
    await changeAccess("set-role", departing.address, "moderator");
    const departure = await verify(departing, await begin(departing));
    const confirm = { confirmation: "DELETE", password };
    assert.equal((await publicRequest("delete-account", confirm, departure)).status, 400);
    assert.equal((await publicRequest("delete-account", { ...confirm, code: "abcdef" }, departure)).status, 400);
    const deleteStaff = async cookie => publicRequest("delete-account", { ...confirm, code: await otpCode(departing.key) }, cookie);
    const [erasure, demotion] = await Promise.allSettled([
      deleteStaff(departure), changeAccess("set-role", departing.address, "user"),
    ]);
    assert.equal(erasure.status, "fulfilled");
    if (erasure.value.status === 401) {
      assert.equal(demotion.status, "fulfilled");
      assert.equal((await deleteStaff(await verify(departing, await begin(departing)))).status, 200);
    } else {
      assert.equal(erasure.value.status, 200);
      assert.equal(demotion.status, "rejected");
      assert.equal(demotion.reason.code, "22023");
    }
    assert.equal((await publicRequest("account-details", {}, departure)).status, 401);
    assert.equal((await admin.query('SELECT 1 FROM rt_auth."twoFactor" WHERE "userId"=$1', [departingId])).rowCount, 0);
    assert.equal((await admin.query("SELECT 1 FROM rt_access.principals WHERE user_id=$1", [departingId])).rowCount, 0);
    await registerAccount(departing.address, password);
    const replacement = (await admin.query(`SELECT p.role,u.id,u."emailVerified" FROM rt_access.principals p
      JOIN rt_auth."user" u ON u.id=p.user_id WHERE u.email=$1`, [departing.address])).rows[0];
    assert.notEqual(replacement.id, departingId);
    assert.equal(replacement.role, "user");
    assert.equal(replacement.emailVerified, true);
  });

  await t.test("atomic account erasure, stale tokens, registration as a new user and offline replay", async () => {
    const address = "erasure@example.test";
    const witness = "erasure-witness@example.test";
    const confirm = { confirmation: "DELETE", password };
    async function signIn(email, pwd = password) {
      const response = await publicRequest("sign-in", { email, password: pwd });
      assert.equal(response.status, 200);
      return { Cookie: sessionCookie(response).split(";")[0] };
    }
    async function provision(email) {
      return registerAccount(email, password);
    }
    const oldVerification = await provision(address);
    await provision(witness);
    const old = (await admin.query('SELECT id FROM rt_auth."user" WHERE email=$1', [address])).rows[0].id;
    const witnessId = (await admin.query('SELECT id FROM rt_auth."user" WHERE email=$1', [witness])).rows[0].id;
    const first = await signIn(address);
    const second = await signIn(address);
    const other = await signIn(witness);
    await admin.query(`
      WITH building AS (
        INSERT INTO public.buildings(source_name, retrieved_at) VALUES ('test', now()) RETURNING id
      ), claim AS (
        INSERT INTO rt_residency.claims(account_id, building_id)
        SELECT $1, id FROM building RETURNING id
      ), verification AS (
        INSERT INTO rt_residency.cases(claim_id, kind)
        SELECT id, 'initial' FROM claim RETURNING id
      )
      INSERT INTO rt_access.residency_assignments(case_id, user_id) SELECT id, $1 FROM verification
    `, [old]);
    assert.equal((await publicRequest("forgot-password", { email: address })).status, 202);
    const oldReset = verificationToken(takeTestAuthMail("password-reset").url);
    await assert.rejects(runtime.query('DELETE FROM rt_auth."user" WHERE id=$1', [old]), { code: "42501" });
    await assert.rejects(runtime.query("SELECT rt_access.purge_identity($1)", [old]), { code: "42501" });
    await assert.rejects(runtime.query("SELECT rt_access.replay_recovery('[]', now())"), { code: "42501" });
    assert.equal((await publicRequest("delete-user", { password }, first)).status, 404);
    assert.equal((await publicRequest("delete-account", confirm)).status, 401);
    assert.equal((await publicRequest("delete-account", confirm, { ...first, Origin: "https://foreign.example.test" })).status, 403);
    assert.equal((await publicRequest("delete-account", { ...confirm, userId: old }, other)).status, 400);
    assert.equal((await publicRequest("delete-account", { ...confirm, confirmation: "delete" }, first)).status, 400);
    assert.equal((await publicRequest("delete-account", { ...confirm, password: password + "wrong" }, first)).status, 403);

    await admin.query(`
      CREATE FUNCTION rt_access.test_erase_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic failure'; END;
      $$;
      CREATE TRIGGER test_erase_failure BEFORE DELETE ON rt_auth."user"
      FOR EACH ROW WHEN (OLD.email = 'erasure@example.test') EXECUTE FUNCTION rt_access.test_erase_failure();
    `);
    try {
      assert.equal((await publicRequest("delete-account", confirm, first)).status, 503);
      assert.equal((await publicRequest("account-details", {}, first)).status, 200);
      assert.equal((await admin.query("SELECT 1 FROM rt_access.recovery_journal WHERE subject_id=$1 AND action='erase'", [old])).rowCount, 0);
      assert.equal((await admin.query("SELECT 1 FROM rt_access.residency_assignments WHERE user_id=$1", [old])).rowCount, 1);
    } finally {
      await admin.query('DROP TRIGGER test_erase_failure ON rt_auth."user"; DROP FUNCTION rt_access.test_erase_failure()');
    }
    await pinQuota(`account:private:erase:${quotaHash("account-quota:" + old)}`, 0);

    const newPassword = randomBytes(24).toString("hex");
    const resetBody = { token: oldReset, password: newPassword, passwordConfirmation: newPassword };
    const [eraseA, eraseB, competingLogin, competingReset, competingRevocation] = await Promise.all([
      publicRequest("delete-account", confirm, first),
      publicRequest("delete-account", confirm, first),
      publicRequest("sign-in", { email: address, password }),
      publicRequest("reset-password", resetBody),
      publicRequest("end-other-sessions", {}, first),
    ]);
    const accepted = [eraseA, eraseB].filter(result => result.status === 200);
    assert.ok([200, 401].includes(competingLogin.status));
    assert.ok([200, 401].includes(competingRevocation.status));
    assert.ok([200, 400].includes(competingReset.status));
    if (competingReset.status === 200) {
      assert.deepEqual([eraseA.status, eraseB.status], [401, 401]);
      const current = await signIn(address, newPassword);
      assert.equal((await publicRequest("delete-account", { ...confirm, password: newPassword }, current)).status, 200);
    } else {
      assert.equal(accepted.length, 1);
      assert.match(sessionCookie(accepted[0]), /Max-Age=0/i);
      assert.deepEqual([eraseA.status, eraseB.status].sort(), [200, 401]);
    }
    assert.equal((await publicRequest("delete-account", confirm, first)).status, 401);
    for (const cookie of [first, second]) assert.equal((await publicRequest("account-details", {}, cookie)).status, 401);
    if (competingLogin.status === 200) {
      assert.equal((await publicRequest("account-details", {}, { Cookie: sessionCookie(competingLogin).split(";")[0] })).status, 401);
    }
    assert.equal((await publicRequest("account-details", {}, other)).status, 200);
    assert.equal((await publicRequest("reset-password", resetBody)).status, 400);
    assert.equal((await publicRequest("verify-email", { token: oldVerification })).status, 400);
    assert.equal((await admin.query("SELECT 1 FROM rt_auth.account WHERE \"userId\"=$1", [old])).rowCount, 0);
    assert.equal((await admin.query("SELECT 1 FROM rt_auth.verification WHERE value=$1", [old])).rowCount, 0);
    assert.equal((await admin.query("SELECT 1 FROM rt_access.residency_assignments WHERE user_id=$1", [old])).rowCount, 0);
    assert.equal((await admin.query("SELECT 1 FROM rt_access.security_events WHERE target_user_id=$1", [old])).rowCount, 0);
    const ledger = (await admin.query("SELECT * FROM rt_access.recovery_journal WHERE subject_id=$1", [old])).rows;
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].action, "erase");
    assert.deepEqual(Object.keys(ledger[0]).sort(), ["action", "event_id", "occurred_at", "subject_id"]);
    assert.doesNotMatch(JSON.stringify(ledger), /@|password|token/i);

    const restore = await admin.connect();
    try {
      await restore.query("BEGIN");
      await restore.query("DELETE FROM rt_access.recovery_journal WHERE subject_id=$1", [old]);
      await restore.query('INSERT INTO rt_auth."user"(id,name,email,"emailVerified") VALUES ($1,\'\',$2,true)', [old, address]);
      const cutoff = (await restore.query("SELECT clock_timestamp() AS cutoff")).rows[0].cutoff;
      const manifest = (await restore.query(`
        SELECT gen_random_uuid() AS event_id, $1::text AS subject_id, 'restrict' AS action,
          $2::timestamptz - interval '1 second' AS occurred_at
      `, [witnessId, cutoff])).rows;
      const events = JSON.stringify([...ledger, ...manifest]);
      await restore.query("SELECT rt_access.replay_recovery($1, $2)", [events, cutoff]);
      await restore.query("SELECT rt_access.replay_recovery($1, $2)", [events, cutoff]);
      assert.equal((await restore.query('SELECT 1 FROM rt_auth."user" WHERE id=$1', [old])).rowCount, 0);
      const state = (await restore.query("SELECT role,status FROM rt_access.principals WHERE user_id=$1", [witnessId])).rows[0];
      assert.deepEqual(state, { role: "user", status: "blocked" });
      assert.equal((await restore.query("SELECT 1 FROM rt_auth.session")).rowCount, 0);
      assert.equal((await restore.query("SELECT 1 FROM rt_auth.verification")).rowCount, 0);
    } finally {
      await restore.query("ROLLBACK");
      restore.release();
    }

    assert.equal((await publicRequest("register", registrationBody(address))).status, 202);
    const verification = verificationToken(takeTestAuthMail("verification").url);
    assert.equal((await publicRequest("sign-in", { email: address, password: newPassword })).status, 401);
    await completeRegistration(verification, newPassword);
    const recreated = (await admin.query(`
      SELECT u.id,u."emailVerified",p.role FROM rt_auth."user" u
      JOIN rt_access.principals p ON p.user_id=u.id WHERE u.email=$1`, [address])).rows[0];
    assert.notEqual(recreated.id, old);
    assert.equal(recreated.role, "user");
    assert.equal(recreated.emailVerified, true);
    assert.equal((await publicRequest("verify-email", { token: oldVerification })).status, 400);
    const newCookie = await signIn(address, newPassword);
    assert.equal((await publicRequest("account-details", {}, newCookie)).status, 200);
    assert.equal((await admin.query("SELECT 1 FROM rt_access.residency_assignments WHERE user_id=$1", [recreated.id])).rowCount, 0);
  });

  await t.test("Chromium registration, account, TOTP, password recovery and erasure through HTTPS", {
    skip: browserPort ? false : "Set RENTTRUTH_TEST_AUTH_HTTPS_PORT and the local certificate paths; run the Next build first",
  }, async browserTest => {
    await seedResidencyBuilding(admin);
    await admin.query(`CREATE ROLE rating_browser_login LOGIN PASSWORD '${password}';
      GRANT renttruth_rating_reader TO rating_browser_login;
      CREATE ROLE staff_console_browser_login LOGIN PASSWORD '${password}';
      GRANT renttruth_staff_console TO staff_console_browser_login`);
    const staffConsole = new Pool({ connectionString: loginUrl("staff_console_browser_login") });
    browserTest.after(() => staffConsole.end());
    const probe = new Pool({ connectionString: loginUrl("monitor_probe_test_login") });
    const backup = new Pool({ connectionString: loginUrl("backup_reporter_test_login") });
    browserTest.after(() => Promise.all([probe.end(), backup.end()]));
    await assert.rejects(probe.query("SELECT rt_monitor.record_backup('healthy',now())"), { code: "42501" });
    await assert.rejects(backup.query("SELECT rt_monitor.record_backup('healthy',null)"), { code: "22023" });
    await assert.rejects(backup.query("SELECT rt_monitor.record_backup('healthy',now()+interval '1 day')"), { code: "22023" });
    await browserTest.test("WAL command completion, failures, staleness and immediate disablement", {
      skip: (await admin.query("SHOW archive_mode")).rows[0].archive_mode === "off"
        ? "Start the disposable cluster with archive_mode=on and no archive destination" : false,
    }, async () => checkWalMonitoring(admin, probe, staffConsole));
    const observe = () => promisify(execFile)(process.execPath, ["scripts/monitoring/observe.mjs", "probe"], {
      env: { ...process.env, RENTTRUTH_MONITOR_PROBE_DATABASE_URL: loginUrl("monitor_probe_test_login"),
        DATABASE_URL: loginUrl("catalog_test_login"), RENTTRUTH_EVIDENCE_LINUX_ACCEPTED: "0" },
    });
    await observe();
    const knownSuccess = (await admin.query(`SELECT last_success_at FROM rt_monitor.observations WHERE component='catalog'`)).rows[0].last_success_at;
    assert.ok(knownSuccess instanceof Date);
    await admin.query("REVOKE SELECT ON public.catalog_public_building_profiles FROM renttruth_catalog_reader");
    try {
      await assert.rejects(observe(), { code: 1 });
      const result = (await admin.query(`SELECT state,last_success_at FROM rt_monitor.observations WHERE component='catalog'`)).rows[0];
      assert.equal(result.state, "unavailable");
      assert.deepEqual(result.last_success_at, knownSuccess);
    } finally {
      await admin.query("GRANT SELECT ON public.catalog_public_building_profiles TO renttruth_catalog_reader");
    }
    await backup.query("SELECT rt_monitor.record_backup('healthy',now()-interval '3 days')");
    for (const sql of ["SELECT * FROM rt_access.residency_audit", "SELECT * FROM rt_monitor.observations", "SELECT * FROM rt_residency.claims",
      "SELECT * FROM rt_evidence.documents", "SELECT rt_residency.pending_assignments()",
      "SELECT rt_access.operator_residency_permission('synthetic@example.test','residency.assign',true)"]) {
      await assert.rejects(staffConsole.query(sql), { code: "42501" });
    }
    const reader = new Pool({ connectionString: loginUrl("rating_browser_login") });
    try {
      for (const table of ["rt_reviews.revisions", "rt_auth.session", "rt_residency.claims", "rt_reviews.moderation_decisions"]) {
        await assert.rejects(reader.query(`SELECT * FROM ${table}`), { code: "42501" });
      }
    } finally {
      await reader.end();
    }
    setEnvironment(browserTest, {
      DATABASE_URL: loginUrl("catalog_test_login"),
      RENTTRUTH_RATING_DATABASE_URL: loginUrl("rating_browser_login"),
      RENTTRUTH_REVIEW_DATABASE_URL: await reviewTestUrl(admin, url, password, "browser"),
      RENTTRUTH_REVIEW_MODERATION_DATABASE_URL: await moderationTestUrl(admin, url, password, "browser"),
    });
    const residency = await residencyHarness(browserTest, admin, url, password, residencyServices, "browser");
    setEnvironment(browserTest, {
      RENTTRUTH_RESIDENCY_REVIEW_DATABASE_URL: loginUrl("residency_browser_1"),
      RENTTRUTH_STAFF_CONSOLE_DATABASE_URL: loginUrl("staff_console_browser_login"),
      RENTTRUTH_EVIDENCE_LINUX_ACCEPTED: "0",
    });
    await checkBrowser(browserTest, password, changeAccess, residency, admin, staffConsole, () =>
      pinQuota("account:sign-in:" + quotaHash("registration-email:browser@example.test"), 0));
  });

  await t.test("offline replay invalidates restored backup codes and preserves TOTP", async () => {
    const address = "restored-codes@example.test";
    await registerAccount(address, password);
    const signIn = () => publicRequest("sign-in", { email: address, password });
    const initial = { Cookie: sessionCookie(await signIn()).split(";")[0] };
    const setup = await (await publicRequest("totp-setup", { password }, initial)).json();
    const { uri, backupCodes } = setup.totp;
    const key = new URL(uri).searchParams.get("secret");
    assert.equal((await publicRequest("totp-enable", { code: await otpCode(key) }, initial)).status, 200);
    await admin.query("SELECT rt_access.replay_recovery('[]', now())");
    const challenge = await signIn();
    assert.equal(challenge.status, 202);
    assert.equal((await challenge.json()).backupAllowed, false);
    const pending = challengeCookie(challenge);
    assert.equal((await publicRequest("sign-in-backup", { code: backupCodes[0] }, pending)).status, 401);
    assert.equal((await publicRequest("sign-in-totp", { code: await otpCode(key) }, pending)).status, 200);
  });

  await t.test("the global mail rate gate admits only one request at the limit", async () => {
    await pinQuota("registration:email-delivery", 149);
    const responses = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      publicRequest("resend-verification", { email: `budget-${index}@example.test` }),
    ));
    assert.deepEqual(responses.map(response => response.status).sort(), [202, 429, 429, 429, 429, 429]);
  });

  await t.test("reviews isolate staff access and serialize submissions, publication and withdrawal", async () => {
    await checkReviewSchema(admin, url, password);
  });

  await t.test("private evidence storage authorizes, rotates, expires, reconciles and retries deletion", async () => {
    await checkEvidenceStorage(admin, url, password);
  });

  await t.test("residency workflow keeps applications private and requires independent appeals", async workflow => {
    await checkResidencyWorkflow(workflow, admin, url, password, residencyServices, origin);
  });

  await t.test("review drafts are private, resumable and submitted once per saved version", async reviewTest => {
    await checkReviewDrafts(reviewTest, admin, url, password);
  });
  await t.test("moderation isolates authors and serializes decisions, suspension, withdrawal and recovery", async moderationTest => {
    await checkReviewModeration(moderationTest, admin, url, password);
  });
  await t.test("casework isolates actors, restores appeals, and moderates management responses", async casework => {
    await checkReviewCasework(casework, admin, url, password);
  });
  if (process.env.RENTTRUTH_TEST_RATING_LOAD === "1") {
    await t.test("building rating plans on synthetic populations", async ratingTest => checkRatingLoad(admin, ratingTest));
  }
});

async function checkWalMonitoring(admin, probe, staffConsole) {
  const session = randomUUID();
  const waitFor = async sql => {
    for (let attempt = 0; attempt < 120; attempt++) {
      const value = (await admin.query(sql)).rows[0].ready;
      if (value) return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.fail("Timed out waiting for the disposable archiver");
  };
  const good = process.platform === "win32" ? "cmd.exe /d /c exit 0" : "true";
  const bad = process.platform === "win32" ? "cmd.exe /d /c exit 1" : "false";
  async function configure(command) {
    await admin.query("ALTER SYSTEM SET archive_command TO '" + command + "'");
    await admin.query("SELECT pg_reload_conf()");
    await waitFor("SELECT btrim(current_setting('archive_command')) = '" + command + "' AS ready");
  }
  const read = async () => (await staffConsole.query("SELECT * FROM rt_monitor.snapshot($1) WHERE component='wal'", [session])).rows[0];
  assert.equal((await admin.query("SHOW archive_command")).rows[0].archive_command, "");
  assert.equal((await admin.query("SHOW archive_library")).rows[0].archive_library, "");
  await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified","twoFactorEnabled")
    VALUES ($1,'',$1 || '@example.test',true,true)`, [session]);
  try {
    await admin.query("UPDATE rt_access.principals SET role='admin' WHERE user_id=$1", [session]);
    await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
      VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [session]);
    await admin.query("INSERT INTO rt_access.session_assurance(session_id,method) VALUES ($1,'totp')", [session]);
    assert.equal((await read()).state, "not_configured");
    await configure(good);
    await admin.query("SELECT pg_switch_wal()");
    await waitFor("SELECT last_archived_time IS NOT NULL AS ready FROM pg_stat_archiver");
    await probe.query("SELECT rt_monitor.observe_wal()");
    const success = await read();
    assert.equal(success.state, "not_verified");
    assert.equal(success.wal_configured, true);
    assert.ok(success.last_success_at instanceof Date);
    await admin.query("UPDATE rt_monitor.observations SET state='healthy' WHERE component='wal'");
    await configure("");
    const disabled = await read();
    assert.equal(disabled.state, "not_configured");
    assert.equal(disabled.wal_configured, false);
    assert.deepEqual(disabled.last_success_at, success.last_success_at);

    await configure(bad);
    await admin.query("SELECT pg_create_restore_point('synthetic_wal_monitor'), pg_switch_wal()");
    await waitFor("SELECT last_failed_time > last_archived_time AS ready FROM pg_stat_archiver");
    await probe.query("SELECT rt_monitor.observe_wal()");
    assert.equal((await read()).state, "warning");
    await admin.query("UPDATE rt_monitor.observations SET observed_at=now()-interval '3 hours',last_success_at=null WHERE component='wal'");
    assert.equal((await read()).state, "stale");
  } finally {
    await configure("");
    await admin.query("SELECT rt_access.purge_identity($1)", [session]);
  }
}

async function checkBrowser(t, password, changeAccess, residency, admin, staffConsole, resetBrowserSignInQuota) {
  const next = (await import("next")).default;
  const app = next({ dev: false, hostname: "127.0.0.1", quiet: true });
  await app.prepare();
  t.after(() => app.close());
  const backend = httpServer(app.getRequestHandler());
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  t.after(() => { backend.closeAllConnections(); backend.close(); });
  const builtOrigin = `http://127.0.0.1:${backend.address().port}`;
  const anonymousAccount = await fetch(builtOrigin + "/account", { redirect: "manual" });
  assert.equal(anonymousAccount.status, 307);
  assert.equal(anonymousAccount.headers.get("location"), "/sign-in");
  assert.match(anonymousAccount.headers.get("cache-control"), /no-store/);
  assert.equal((await fetch(builtOrigin + "/api/auth/sign-in/email", { method: "POST" })).status, 404);
  assert.equal((await fetch(builtOrigin + "/api/auth/register", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(registrationBody("production-closed@example.test")),
  })).status, 503);
  assert.equal((await fetch(builtOrigin + "/api/auth/forgot-password", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "production-closed@example.test" }),
  })).status, 503);

  const requestUrls = [];
  const mailPaths = new Set(["/api/auth/register", "/api/auth/resend-verification", "/api/auth/forgot-password"]);
  const proxy = httpsServer({
    cert: await readFile(process.env.RENTTRUTH_TEST_AUTH_HTTPS_CERT),
    key: await readFile(process.env.RENTTRUTH_TEST_AUTH_HTTPS_KEY),
  }, async (request, response) => {
    try {
      requestUrls.push(request.url);
      if (request.method === "POST" && /^\/api\/residency\/(?:list|begin|upload|discard|submit|appeal)$/.test(request.url)) {
        const result = await residencyRequest(new Request(origin + request.url, {
          method: "POST", headers: request.headers, body: request, duplex: "half",
        }), request.url.split("/").at(-1), residency);
        response.writeHead(result.status, Object.fromEntries(result.headers));
        response.end(Buffer.from(await result.arrayBuffer()));
        return;
      }
      if (request.method === "POST" && mailPaths.has(request.url)) {
        const result = await handleAuthRequest(new Request(origin + request.url, {
          method: "POST", headers: request.headers, body: request, duplex: "half",
        }), request.url.slice("/api/auth/".length));
        const headers = Object.fromEntries(result.headers);
        delete headers["set-cookie"];
        response.writeHead(result.status, { ...headers, "Set-Cookie": result.headers.getSetCookie() });
        response.end(await result.text());
        return;
      }
      const upstream = httpRequest({
        host: "127.0.0.1", port: backend.address().port, method: request.method,
        path: request.url,
        headers: { ...request.headers, "x-forwarded-proto": "https", "x-forwarded-host": request.headers.host },
      }, incoming => {
        response.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(response);
      });
      upstream.on("error", () => { response.statusCode = 502; response.end(); });
      request.pipe(upstream);
    } catch {
      response.statusCode = 500;
      response.end();
    }
  });
  proxy.listen(Number(browserPort), "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });

  const browser = await chromium.launch({
    executablePath: process.env.RENTTRUTH_TEST_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  await t.test("Public navigation, accessibility and responsive layout over HTTPS", { timeout: 120_000 }, () =>
    checkPublicUi(browser, origin));
  await t.test("address combobox handles keyboard, focus, touch, late replies and network failures over HTTPS", { timeout: 120_000 }, () =>
    checkAddressSearchBrowser(browser, origin));
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const policyMessages = [];
  page.on("console", message => { if (/content security policy/i.test(message.text())) policyMessages.push(message.text()); });
  t.after(() => assert.deepEqual(policyMessages, [], "no CSP violations in the whole browser scenario"));
  const adminSections = ["review-moderation", "complaints", "appeals", "management-replies", "residency-verification", "representatives"];
  async function expectStaffRoute(path, status) {
    const response = await page.request.get(origin + path);
    assert.equal(response.status(), status, path);
    assert.match(response.headers()["cache-control"], /no-store/, path);
    assert.equal(response.headers()["referrer-policy"], "no-referrer", path);
  }
  async function expectAdminDenied() {
    for (const path of ["/admin", "/admin/security-audit", "/admin/staff", "/admin/residency-assignments", "/admin/system-health",
      ...adminSections.map(section => "/admin/" + section)]) {
      await expectStaffRoute(path, 404);
    }
  }
  await expectAdminDenied();
  await page.goto(origin + "/buildings/" + syntheticBin);
  await page.getByRole("link", { name: "Verify residency" }).click();
  assert.equal(await page.getByRole("main").getByRole("link", { name: "Sign in", exact: true }).getAttribute("href"),
    "/sign-in?residency=" + syntheticBin);
  assert.equal((await page.request.get(origin + "/account/reviews/1700099")).status(), 404);
  await admin.query(`WITH unpublished AS (
    INSERT INTO public.buildings(source_name,retrieved_at) VALUES ('Synthetic unpublished fixture',now()) RETURNING id
  ) INSERT INTO public.building_identifiers(building_id,identifier_type,identifier_value,source_name,retrieved_at,verified_at)
    SELECT id,'bin','1700098','Synthetic',now(),now() FROM unpublished`);
  assert.equal((await page.request.get(origin + "/account/reviews/1700098")).status(), 404);
  await page.goto(origin);
  await page.getByRole("link", { name: "Write a review" }).click();
  await page.getByText("Find your building to write a review.").waitFor();
  await page.reload();
  const search = page.getByRole("combobox", { name: "Building address" });
  await page.getByText("Find your building to write a review.").waitFor();
  assert.equal(await search.evaluate(input => document.activeElement === input), true);
  await search.fill("999 Synthetic Ex");
  await page.getByRole("option").filter({ hasText: "999 Synthetic Example Way" }).click();
  await page.waitForURL(origin + "/account/reviews/" + syntheticBin);
  await page.getByRole("link", { name: "Create an account" }).waitFor();
  assert.match((await page.request.get(page.url())).headers()["cache-control"], /no-store/);
  await page.getByRole("link", { name: "Create an account" }).click();
  await page.waitForURL(origin + "/sign-up?review=" + syntheticBin);
  await page.reload();
  await page.getByLabel("Email address").fill("browser@example.test");
  assert.equal(await page.locator("input").count(), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole("button", { name: "Send verification email", exact: true }).click();
  await page.getByRole("status").getByText(/check your inbox/).waitFor();
  assert.deepEqual(await context.cookies(), []);
  await page.getByRole("button", { name: "Send verification email", exact: true }).click();
  await page.getByRole("status").getByText(/check your inbox/).waitFor();
  const message = takeTestAuthMail("verification");
  assert.equal(new URL(message.url).search, "?review=" + syntheticBin);
  await page.goto(message.url);
  await page.waitForFunction(() => location.hash === "");
  await page.reload();
  await page.getByRole("button", { name: "Verify email" }).click();
  await page.getByText("Open the verification link in your original email again, or request a new verification email.").waitFor();
  assert.equal(await page.getByRole("link", { name: "Request a new verification email" }).getAttribute("href"),
    "/sign-up?review=" + syntheticBin);
  await checkFinalUi(page, "verify_email_reload");
  await page.goto(message.url);
  await page.waitForFunction(() => location.hash === "");
  const verified = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/verify-email");
  await page.getByRole("button", { name: "Verify email" }).click();
  assert.equal((await verified).status(), 200);
  await page.getByRole("status").getByText(/Your email is verified/).waitFor();
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Set password" }).click();
  await page.getByRole("status").getByText(/Your account is ready/).waitFor();
  assert.equal(new URL(page.url()).hash, "");
  assert.deepEqual(await context.cookies(), []);
  assert.ok(requestUrls.every(url => !url.includes(verificationToken(message.url)) && !url.includes(password)));
  async function signIn(pwd, continuation = false, linkName = "Sign in") {
    if (continuation) await page.getByRole("main").getByRole("link", { name: linkName, exact: true }).click();
    else await page.getByRole("navigation", { name: "Account" }).getByRole("link", { name: "Sign In", exact: true }).click();
    await page.getByLabel("Email address").fill("browser@example.test");
    await page.getByLabel("Password", { exact: true }).fill(pwd);
    const signedIn = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/sign-in");
    await page.getByRole("button", { name: "Sign In", exact: true }).click();
    assert.equal((await signedIn).status(), 200);
    await page.getByRole("button", { name: "Sign Out" }).waitFor();
    await page.waitForURL(origin + (continuation ? "/account/reviews/" + syntheticBin : "/"));
  }
  await signIn(password, true);
  await page.getByText(/Verified residency at this building is required/).waitFor();
  const [cookie] = await context.cookies();
  assert.equal(cookie.secure && cookie.httpOnly, true);
  assert.equal(cookie.domain, "127.0.0.1");
  assert.equal(cookie.sameSite, "Lax");
  assert.equal(await page.evaluate(() => document.cookie), "");
  await page.getByRole("link", { name: "My Account" }).click();
  await page.getByRole("heading", { name: "My account" }).waitFor();
  await page.getByText("browser@example.test", { exact: true }).waitFor();
  await page.getByText("Current session", { exact: true }).waitFor();
  await checkFinalUi(page, "account");
  const accountPage = await page.request.get(origin + "/account");
  assert.match(accountPage.headers()["cache-control"], /no-store/);
  assert.ok(!(await accountPage.text()).includes("browser@example.test"));
  await page.goto(origin + "/account/reviews/" + syntheticBin);
  await page.getByRole("link", { name: "Verify residency" }).click();
  await page.getByRole("heading", { name: "My Verifications" }).waitFor();
  assert.equal(new URL(page.url()).search, "?review=" + syntheticBin);
  await page.reload();
  assert.match((await page.request.get(page.url())).headers()["cache-control"], /no-store/);
  await page.getByLabel("Residence status").selectOption("former");
  await page.getByLabel("Move-out date").fill("2001-07-16");
  await page.getByRole("button", { name: "Start application" }).click();
  await page.getByRole("status").getByText(/within the past 24 months/).waitFor();
  await page.getByLabel("Residence status").selectOption("current");
  await page.getByRole("button", { name: "Start application" }).click();
  await page.getByRole("heading", { name: "Draft" }).waitFor();
  await checkFinalUi(page, "residency_draft");
  assert.equal(await page.getByRole("button", { name: "Upload document" }).isDisabled(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const applicantCases = await page.request.post(origin + "/api/residency/list", { headers: { Origin: origin }, data: {} });
  const { cases: [{ id: caseId }] } = await applicantCases.json();
  const binaryHeaders = { Origin: origin, "Content-Type": "application/octet-stream", "X-Residency-Case": caseId };
  assert.equal((await page.request.post(origin + "/api/residency/upload?production-gate", {
    headers: binaryHeaders, data: syntheticPng,
  })).status(), 503);
  assert.equal((await page.request.post(origin + "/api/residency/upload", {
    headers: binaryHeaders, data: syntheticPng,
  })).status(), 201);
  await page.reload();
  await page.getByRole("button", { name: "Submit for review" }).click();
  await page.getByRole("heading", { name: "Under review" }).waitFor();
  await page.goto(origin + "/account/reviews/" + syntheticBin);
  await page.getByRole("link", { name: "Verify residency", exact: true }).waitFor();
  const blockedDraft = await page.request.post(origin + "/api/reviews/save", {
    headers: { Origin: origin }, data: { bin: syntheticBin, version: null, body: "Synthetic text", scores: Array(16).fill(null), step: 0 },
  });
  assert.equal(blockedDraft.status(), 403);
  await page.getByRole("link", { name: "My Account" }).click();
  await page.getByRole("link", { name: "My Verifications" }).click();
  await page.getByRole("heading", { name: "Under review" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "View building (BIN " + syntheticBin + ")" }).getAttribute("href"),
    "/buildings/" + syntheticBin);
  await admin.query(`UPDATE rt_residency.claims SET status='verified' WHERE id=(
    SELECT claim_id FROM rt_residency.cases WHERE id=$1
  )`, [caseId]);
  await admin.query("UPDATE rt_residency.cases SET workflow_stage='approved',closed_at=now() WHERE id=$1", [caseId]);
  await page.reload();
  await page.getByRole("link", { name: "Write or edit your review" }).click();
  await page.getByRole("heading", { name: "Noise and comfort" }).waitFor();
  await checkFinalUi(page, "review_wizard");
  assert.equal(await page.getByLabel("Sound insulation").inputValue(), "");
  await page.getByLabel("Sound insulation").selectOption("0");
  await page.getByRole("button", { name: "Save and continue" }).click();
  await page.getByRole("heading", { name: "Apartment and utilities" }).waitFor();
  await page.getByRole("button", { name: "Save and continue" }).click();
  await page.getByRole("heading", { name: "Building and amenities" }).waitFor();
  await page.getByRole("button", { name: "Save and continue" }).click();
  await page.getByRole("heading", { name: "Management and written review" }).waitFor();
  const reviewText = "Synthetic private review for the browser test.";
  await page.getByLabel("Written review").fill(reviewText);
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.getByRole("status").getByText("Private draft saved.").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.ok(!(await (await page.request.get(origin + "/buildings/" + syntheticBin)).text()).includes(reviewText));
  await page.getByRole("button", { name: "Sign Out", exact: true }).click();
  await page.getByRole("heading", { name: "Sign in to RentInside" }).waitFor();
  const signedOutEditor = await page.request.get(origin + "/account/reviews/" + syntheticBin);
  assert.ok(!(await signedOutEditor.text()).includes(reviewText));
  await page.goto(origin + "/sign-in?review=https%3A%2F%2Fexample.invalid");
  assert.equal(await page.getByRole("link", { name: "Forgot your password?" }).getAttribute("href"), "/forgot-password");
  await page.goto(origin + "/sign-in?residency=" + syntheticBin);
  await page.getByRole("link", { name: "Forgot your password?" }).click();
  assert.equal(await page.getByRole("link", { name: "Back to sign in" }).getAttribute("href"), "/sign-in?residency=" + syntheticBin);
  await page.goto(origin + "/sign-in?review=" + syntheticBin);
  await page.getByRole("link", { name: "Forgot your password?" }).click();
  await page.waitForURL(origin + "/forgot-password?review=" + syntheticBin);
  await page.getByRole("link", { name: "Back to sign in" }).click();
  await page.waitForURL(origin + "/sign-in?review=" + syntheticBin);
  await page.getByRole("link", { name: "Forgot your password?" }).click();
  await page.getByLabel("Email address").fill("browser@example.test");
  await page.getByRole("button", { name: "Send reset link" }).click();
  await page.getByRole("status").getByText(/check your inbox/).waitFor();
  const recovery = takeTestAuthMail("password-reset");
  assert.equal(new URL(recovery.url).search, "?review=" + syntheticBin);
  await page.goto(recovery.url);
  await page.waitForFunction(() => location.hash === "");
  assert.equal(new URL(page.url()).search, "?review=" + syntheticBin);
  const newPassword = randomBytes(24).toString("hex");
  await page.getByLabel("New password", { exact: true }).fill(newPassword);
  await page.getByLabel("Confirm new password").fill(newPassword);
  await page.getByRole("button", { name: "Reset password" }).click();
  await page.getByRole("status").getByText(/Your password has been reset/).waitFor();
  await page.getByRole("navigation", { name: "Account" }).getByRole("link", { name: "Sign In", exact: true }).waitFor();
  assert.deepEqual(await context.cookies(), []);
  await checkFinalUi(page, "reset_password_complete");
  await signIn(newPassword, true, "Back to sign in");
  await page.getByRole("link", { name: "My Account" }).click();
  await page.getByRole("link", { name: "My Reviews", exact: true }).click();
  await page.getByRole("link", { name: "Continue draft for building " + syntheticBin }).click();
  assert.equal(await page.getByLabel("Written review").inputValue(), reviewText);
  await page.getByRole("button", { name: "Preview review" }).click();
  await page.getByRole("heading", { name: "Preview your review" }).waitFor();
  await page.getByText(reviewText, { exact: true }).waitFor();
  await page.getByText(/0 ratings entered/).waitFor();
  await page.getByRole("button", { name: "Submit for moderation" }).click();
  await page.getByRole("status").getByText("Your review was submitted for moderation.").waitFor();
  assert.ok(!(await (await page.request.get(origin + "/buildings/" + syntheticBin)).text()).includes(reviewText));
  const original = (await admin.query(`SELECT r.id,v.id AS revision FROM rt_reviews.reviews r
    JOIN rt_reviews.revisions v ON v.review_id=r.id WHERE v.body=$1`, [reviewText])).rows[0];
  // Seed an approval for the author-side UI. The staff decision route is tested separately below.
  await admin.query(`WITH d AS (
    INSERT INTO rt_reviews.moderation_decisions(review_id,revision_id,outcome,reason_code)
    VALUES ($1,$2,'approved','policy_checked') RETURNING id
  ) INSERT INTO rt_reviews.publications(review_id,revision_id,decision_id,show_month)
    SELECT $1,$2,id,false FROM d`, [original.id, original.revision]);
  await page.goto(origin + "/account/reviews");
  await page.getByText("This review has an active publication.").waitFor();
  await page.getByRole("link", { name: "Edit review" }).click();
  await page.getByText(/editing a new revision/).waitFor();
  for (let step = 0; step < 3; step++) {
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === "/api/reviews/save");
    await page.getByRole("button", { name: "Save and continue" }).click();
    assert.equal((await saved).status(), 200);
  }
  await page.getByLabel("Written review").fill("Synthetic edit of the browser review.");
  await page.getByRole("button", { name: "Preview review" }).click();
  await page.getByRole("button", { name: "Submit for moderation" }).click();
  await page.getByRole("status").getByText("Your review was submitted for moderation.").waitFor();
  assert.equal((await admin.query("SELECT revision_id FROM rt_reviews.publications WHERE review_id=$1", [original.id])).rows[0].revision_id, original.revision);
  await page.goto(origin + "/account/reviews");
  await page.getByRole("button", { name: "Withdraw review", exact: true }).click();
  await page.getByRole("button", { name: "Confirm withdrawal" }).click();
  await page.getByText("Withdrawn", { exact: true }).waitFor();
  assert.equal((await admin.query("SELECT 1 FROM rt_reviews.publications WHERE review_id=$1", [original.id])).rowCount, 0);
  await page.goto(origin + "/account");
  await page.getByText("Current session", { exact: true }).waitFor();
  const other = await browser.newContext({ ignoreHTTPSErrors: true, userAgent: "Firefox/123.0" });
  t.after(() => other.close());
  async function otherDeviceSignIn(pwd) {
    const result = await other.request.post(origin + "/api/auth/sign-in", {
      headers: { Origin: origin, "User-Agent": "Firefox/123.0" },
      data: { email: "browser@example.test", password: pwd },
    });
    assert.equal(result.status(), 200);
  }
  await otherDeviceSignIn(newPassword);
  await page.reload();
  await page.getByRole("button", { name: "End session in Firefox" }).click();
  await page.getByRole("status").getByText("Session ended.", { exact: true }).waitFor();
  const refused = await other.request.get(origin + "/account", { maxRedirects: 0 });
  assert.equal(refused.status(), 307);
  await otherDeviceSignIn(newPassword);
  const changedPassword = randomBytes(24).toString("hex");
  await page.getByRole("region", { name: "Change password" }).getByLabel("Current password").fill(newPassword);
  await page.getByLabel("New password", { exact: true }).fill(changedPassword);
  await page.getByLabel("Confirm new password").fill(changedPassword);
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByRole("status").getByText(/Password changed/).waitFor();
  assert.equal((await other.request.get(origin + "/account", { maxRedirects: 0 })).status(), 307);
  await page.getByRole("button", { name: "Sign out on all devices", exact: true }).click();
  await page.getByRole("heading", { name: "Sign in to RentInside" }).waitFor();
  assert.deepEqual(await context.cookies(), []);
  assert.equal((await other.request.get(origin + "/account", { maxRedirects: 0 })).status(), 307);
  await signIn(changedPassword);
  await expectAdminDenied();
  await page.getByRole("link", { name: "My Account" }).click();
  await page.getByRole("heading", { name: "Two-factor authentication" }).waitFor();
  await page.getByLabel("Password", { exact: true }).fill(changedPassword);
  await page.getByRole("button", { name: "Set up authenticator" }).click();
  await page.getByText("Recovery codes", { exact: true }).waitFor();
  const key = await page.locator("code").textContent();
  await page.getByRole("checkbox", { name: "I saved my recovery codes." }).check();
  await page.getByLabel("Authenticator code").fill(await otpCode(key));
  await page.getByRole("button", { name: "Confirm setup" }).click();
  await page.getByRole("heading", { name: "Sign in to RentInside" }).waitFor();
  await changeAccess("set-role", "browser@example.test", "moderator");
  await page.getByLabel("Email address").fill("browser@example.test");
  await page.getByLabel("Password", { exact: true }).fill(changedPassword);
  const firstFactor = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/sign-in");
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  assert.equal((await firstFactor).status(), 202);
  await page.getByLabel("Authenticator code").fill(await otpCode(key));
  assert.equal(await page.getByRole("button", { name: "Use a recovery code" }).count(), 0);
  assert.equal((await page.request.get(origin + "/account", { maxRedirects: 0 })).status(), 307);
  await expectStaffRoute("/admin", 404);
  await page.getByRole("button", { name: "Verify code" }).click();
  await page.getByRole("link", { name: "My Account" }).click();
  await page.getByText(/An authenticator app is required for staff accounts/).waitFor();
  await page.getByRole("link", { name: "Administration", exact: true }).click();
  await page.getByRole("heading", { name: "Dashboard" }).waitFor();
  await page.getByText("Moderator", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Reviews awaiting moderation", exact: true }).waitFor();
  assert.equal(await page.getByText("Pending representative requests", { exact: true }).count(), 0);
  await expectStaffRoute("/admin/system-health", 404);
  const staffNav = page.getByRole("navigation", { name: "Administration" });
  assert.deepEqual(await staffNav.getByRole("link").allTextContents(),
    ["Dashboard", "Review moderation", "Complaints", "Appeals", "Management replies"]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.ok((await staffNav.boundingBox()).x < (await page.getByRole("main").boundingBox()).x);
  await page.setViewportSize({ width: 375, height: 800 });
  for (const [section, title] of [["complaints", "Complaints"], ["appeals", "Appeals"], ["management-replies", "Management replies"]]) {
    await expectStaffRoute("/admin/" + section, 200);
    await staffNav.getByRole("link", { name: title, exact: true }).click();
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    assert.equal(await staffNav.getByRole("link", { name: title, exact: true }).getAttribute("aria-current"), "page");
  }
  await expectStaffRoute("/admin/representatives", 404);
  await expectStaffRoute("/admin/security-audit", 404);
  await expectStaffRoute("/admin/staff", 404);
  await expectStaffRoute("/admin/residency-assignments", 404);
  await expectStaffRoute("/admin/residency-verification", 404);
  await expectStaffRoute("/account/verification-review", 404);
  await residency.grant("browser@example.test");
  await page.reload();
  await staffNav.getByRole("link", { name: "Residency verification" }).click();
  await page.getByText("No assigned checks.").waitFor();
  await page.goto(origin + "/account");
  await page.getByRole("link", { name: "Assigned verifications" }).click();
  await page.getByText("No assigned checks.").waitFor();
  const syntheticApplicant = randomUUID();
  await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified") VALUES ($1,'',$1 || '@example.test',true)`, [syntheticApplicant]);
  await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
    VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [syntheticApplicant]);
  const reviewerCase = (await residency.pool(false).query(`
    SELECT rt_residency.begin_application($1,$2,'current',NULL,'lease','independent_record') AS id
  `, [syntheticApplicant, syntheticBin])).rows[0].id;
  const evidenceId = await (await residency.files()).upload(syntheticApplicant, reviewerCase, syntheticPng);
  await residency.pool(false).query("SELECT rt_residency.submit_application($1,$2)", [syntheticApplicant, reviewerCase]);
  const reviewerId = (await admin.query('SELECT id FROM rt_auth."user" WHERE email=$1', ["browser@example.test"])).rows[0].id;
  await residency.assign(reviewerCase, reviewerId);
  await page.reload();
  await page.getByRole("heading", { name: "Under review" }).waitFor();
  await expectStaffRoute("/admin/residency-verification", 200);
  await page.goto(origin + "/admin/residency-verification");
  await page.getByRole("heading", { name: "Under review" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Download document 1" }).isDisabled(), true);
  const blockedDownload = await page.request.post(origin + "/api/residency/download", {
    headers: { Origin: origin }, data: { documentId: evidenceId },
  });
  assert.equal(blockedDownload.status(), 503);
  assert.match(blockedDownload.headers()["cache-control"], /no-store/);
  await page.getByLabel("Decision").selectOption("needs_more");
  await page.getByLabel("Reason").selectOption("identity_link");
  await page.getByRole("button", { name: "Record decision" }).click();
  await page.getByRole("heading", { name: "More evidence requested" }).waitFor();
  await page.goto(origin + "/account/verification-review");
  await page.getByRole("heading", { name: "More evidence requested" }).waitFor();
  await page.getByText("Recuse from this case", { exact: true }).click();
  await page.getByLabel("Conflict category").selectOption("personal");
  await page.getByRole("button", { name: "Confirm recusal" }).click();
  await page.getByText("No assigned checks.").waitFor();
  await page.goto(origin + "/admin/residency-verification");
  await page.getByText("No assigned checks.").waitFor();
  await assert.rejects(residency.assign(reviewerCase, reviewerId), { code: "42501" });
  await admin.query("SELECT rt_access.purge_identity($1)", [syntheticApplicant]);
  await checkBrowserAssignments({ page, admin, residency, staffConsole, reviewerId, password: changedPassword, key });
  await residency.grant("browser@example.test", "residency.verify", false);
  await expectStaffRoute("/admin/residency-assignments", 200);
  await expectStaffRoute("/admin/residency-verification", 404);
  assert.equal((await page.request.post(origin + "/api/residency/download", {
    headers: { Origin: origin }, data: { documentId: evidenceId },
  })).status(), 403);
  await residency.grant("browser@example.test", "residency.assign", false);
  await expectStaffRoute("/admin/residency-assignments", 404);
  const reviewAuthor = randomUUID();
  const privateEmail = reviewAuthor + "@example.test";
  const moderationText = "Synthetic review for an assigned browser moderator.";
  await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified")
    VALUES ($1,'Synthetic Hidden Review Author',$2,true)`, [reviewAuthor, privateEmail]);
  await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
    VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [reviewAuthor]);
  const claim = (await admin.query(`INSERT INTO rt_residency.claims(account_id,building_id,status)
    SELECT $1,building_id,'verified' FROM public.building_identifiers
    WHERE identifier_type='bin' AND identifier_value=$2 RETURNING id`, [reviewAuthor, syntheticBin])).rows[0].id;
  await admin.query("SELECT rt_reviews.submit_revision($1,$2,$3,$4::smallint[])", [reviewAuthor, claim, moderationText, Array(16).fill(null)]);
  await page.goto(origin + "/account/review-moderation");
  const reviewCard = page.getByRole("article").filter({ hasText: moderationText });
  await reviewCard.waitFor();
  await expectStaffRoute("/admin/review-moderation", 200);
  await page.goto(origin + "/admin/review-moderation");
  await reviewCard.waitFor();
  const moderationHtml = await (await page.request.get(page.url())).text();
  assert.ok(!moderationHtml.includes(privateEmail));
  assert.ok(!moderationHtml.includes("Synthetic Hidden Review Author"));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await reviewCard.getByLabel("Decision").selectOption("changes_requested");
  await reviewCard.getByLabel("Reason").selectOption("privacy");
  const decisionResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/reviews/moderate");
  await reviewCard.getByRole("button", { name: "Record decision" }).click();
  assert.equal((await decisionResponse).status(), 200);
  await page.getByRole("link", { name: "Decided", exact: true }).click();
  await reviewCard.getByRole("button", { name: "View decision history" }).click();
  await reviewCard.getByText(/Remove details that could identify/).waitFor();
  await page.goto(origin + "/account/review-moderation?filter=decided");
  await reviewCard.waitFor();
  const reportableText = "Synthetic published review for a browser complaint.";
  const reportable = (await admin.query("SELECT rt_reviews.submit_revision($1,$2,$3,$4::smallint[]) AS id",
    [reviewAuthor, claim, reportableText, Array(16).fill(null)])).rows[0].id;
  await admin.query(`WITH decision AS (
      INSERT INTO rt_reviews.moderation_decisions(review_id,revision_id,outcome,reason_code)
      SELECT review_id,id,'approved','policy_checked' FROM rt_reviews.revisions WHERE id=$1 RETURNING *
    ) INSERT INTO rt_reviews.publications(review_id,revision_id,decision_id,show_month)
      SELECT review_id,revision_id,id,false FROM decision`, [reportable]);
  await page.goto(origin + "/buildings/" + syntheticBin);
  const publicCard = page.getByRole("article").filter({ hasText: reportableText });
  await publicCard.getByText("Report review", { exact: true }).click();
  await publicCard.getByLabel("Reason").selectOption("privacy");
  await publicCard.getByRole("button", { name: "Submit report" }).click();
  await publicCard.getByText("Report received.", { exact: true }).waitFor();
  await publicCard.getByRole("link", { name: "Submit a management response" }).click();
  await page.getByText("Verified authority for this building is required.", { exact: true }).waitFor();
  await checkStage3Widths(page, "management_new");
  await page.getByLabel("Public organization name").fill("Synthetic Management Company");
  await page.getByRole("button", { name: "Request verification" }).click();
  await page.getByText("Pending review", { exact: true }).waitFor();
  await checkManagementStates(page, admin, origin);
  await page.goto(origin + "/account/review-cases");
  await page.getByRole("heading", { name: "Review cases" }).waitFor();
  assert.equal(await page.getByText(reportableText, { exact: true }).count(), 0);
  await page.goto(origin + "/admin/complaints");
  assert.equal(await page.getByText(reportableText, { exact: true }).count(), 0);
  await admin.query("SELECT rt_access.purge_identity($1)", [reviewAuthor]);
  await residency.grant("browser@example.test", "residency.verify", false);
  await expectStaffRoute("/admin", 200);
  await expectStaffRoute("/admin/residency-verification", 404);
  await expectStaffRoute("/account/verification-review", 404);
  await changeAccess("set-role", "browser@example.test", "admin");
  await expectStaffRoute("/admin", 404);
  // Start the role-switch checks with a fresh budget for this synthetic account.
  await resetBrowserSignInQuota();
  async function staffSignIn() {
    const first = await context.request.post(origin + "/api/auth/sign-in", {
      headers: { Origin: origin }, data: { email: "browser@example.test", password: changedPassword },
    });
    assert.equal(first.status(), 202);
    const second = await context.request.post(origin + "/api/auth/sign-in-totp", {
      headers: { Origin: origin }, data: { code: await otpCode(key) },
    });
    assert.equal(second.status(), 200);
  }
  await staffSignIn();
  await page.goto(origin + "/admin");
  await page.getByText("Administrator", { exact: true }).waitFor();
  await checkFinalUi(page, "admin_dashboard");
  assert.deepEqual(await staffNav.getByRole("link").allTextContents(),
    ["Dashboard", "Representatives", "Security audit", "Staff & permissions", "System health"]);
  await page.getByRole("link", { name: "Pending representative requests", exact: true }).waitFor();
  assert.equal(await page.getByText("Reviews awaiting moderation", { exact: true }).count(), 0);
  await staffNav.getByRole("link", { name: "System health", exact: true }).click();
  await page.getByRole("heading", { name: "System health", exact: true }).waitFor();
  const health = (name, state) => page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name, exact: true }),
  }).getByText(state, { exact: true }).and(page.locator("span")).waitFor();
  await health("PostgreSQL", "Healthy");
  await health("Building catalog", "Unavailable");
  await health("Mail transport", "Not configured");
  await health("Document processing", "Not verified");
  await health("Evidence cleanup", "Not verified");
  await health("Database backup", "Stale");
  await health("WAL archiving", "Not configured");
  await checkFinalUi(page, "system_health");
  await expectStaffRoute("/admin/system-health", 200);
  const housekeeping = await page.request.get(origin + "/admin/system-health");
  assert.ok(!(await housekeeping.text()).includes(changedPassword));
  await admin.query("DELETE FROM rt_access.role_permissions WHERE role='admin' AND permission='system.health.read'");
  try {
    await expectStaffRoute("/admin/system-health", 404);
    await expectStaffRoute("/admin", 200);
  } finally {
    await admin.query("INSERT INTO rt_access.role_permissions VALUES ('admin','system.health.read')");
  }
  await expectStaffRoute("/admin/residency-assignments", 404);
  await staffNav.getByRole("link", { name: "Staff & permissions", exact: true }).click();
  await page.getByRole("heading", { name: "browser@example.test", exact: true }).waitFor();
  await page.getByLabel("Role", { exact: true }).selectOption("admin");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.waitForURL(url => url.searchParams.get("role") === "admin");
  await page.getByRole("heading", { name: "browser@example.test", exact: true }).waitFor();
  assert.equal(await page.getByRole("listitem").getByText("Moderator", { exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  for (const section of adminSections.slice(0, 4)) await expectStaffRoute("/admin/" + section, 404);
  await expectStaffRoute("/account/review-moderation", 404);
  await staffNav.getByRole("link", { name: "Representatives" }).click();
  await page.getByRole("heading", { name: "Representatives" }).waitFor();
  await expectStaffRoute("/admin/representatives", 200);
  await page.goto(origin + "/account/review-cases?queue=authority");
  await page.getByRole("link", { name: "Management authority", exact: true }).waitFor();
  const authorityBuilding = await seedResidencyBuilding(admin);
  const authorityApplicant = randomUUID();
  const browserStaffId = (await admin.query('SELECT id FROM rt_auth."user" WHERE email=$1', ["browser@example.test"])).rows[0].id;
  await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified")
    VALUES ($1,'',$1 || '@example.test',true)`, [authorityApplicant]);
  const blockedAuthority = (await admin.query(`INSERT INTO rt_reviews.management_authority(account_id,building_id,organization,status)
    VALUES ($1,$2,'Synthetic hidden authority application','pending') RETURNING id`, [authorityApplicant, authorityBuilding])).rows[0].id;
  try {
    assert.match(await (await page.request.get(origin + "/admin/representatives")).text(), /Synthetic hidden authority application/);
    await admin.query("INSERT INTO rt_reviews.staff_building_conflicts VALUES ($1,$2)", [browserStaffId, authorityBuilding]);
    for (const path of ["/admin/representatives", "/account/review-cases?queue=authority"]) {
      const listing = await page.request.get(origin + path);
      assert.equal(listing.status(), 200);
      assert.doesNotMatch(await listing.text(), /Synthetic hidden authority application/);
    }
    const decision = await page.request.post(origin + "/api/reviews/decide-authority", {
      headers: { Origin: origin }, data: { target: blockedAuthority, result: "verified", checked: "on" },
    });
    assert.equal(decision.status(), 403);
  } finally {
    await admin.query("DELETE FROM rt_reviews.staff_building_conflicts WHERE account_id=$1 AND building_id=$2", [browserStaffId, authorityBuilding]);
    await admin.query("SELECT rt_access.purge_identity($1)", [authorityApplicant]);
  }
  await expectStaffRoute("/admin/residency-verification", 404);
  await expectStaffRoute("/account/verification-review", 404);
  await page.goto(origin + "/admin");
  await staffNav.getByRole("link", { name: "Security audit", exact: true }).click();
  const auditPath = origin + "/api/auth/staff-security-events";
  const auditTable = page.getByRole("table", { name: "Recent security events" });
  const auditRead = () => page.request.post(auditPath, { headers: { Origin: origin }, data: {} });
  await page.getByRole("heading", { name: "Security audit" }).waitFor();
  await expectStaffRoute("/admin/security-audit", 200);
  assert.equal(await auditTable.count(), 0);
  const locked = await auditRead();
  assert.equal(locked.status(), 403);
  assert.equal(Object.hasOwn(await locked.json(), "events"), false);
  const privateMarker = "synthetic-audit-target-" + randomUUID();
  await admin.query(`INSERT INTO rt_access.security_events (actor_source, actor_login, target_user_id, action)
    VALUES ('operator', 'synthetic_audit_operator', $1, 'block')`, [privateMarker]);
  async function confirmAudit() {
    await page.getByLabel("Password", { exact: true }).fill(changedPassword);
    await page.getByLabel("Authenticator code", { exact: true }).fill(await otpCode(key));
    await page.getByRole("button", { name: "Confirm and view events" }).click();
    await auditTable.waitFor();
  }
  await confirmAudit();
  await auditTable.getByText("Staff identity confirmed").first().waitFor();
  await auditTable.getByText("Account blocked", { exact: true }).first().waitFor();
  await checkFinalUi(page, "audit_open");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const auditJson = await auditRead();
  assert.equal(auditJson.status(), 200);
  assert.match(auditJson.headers()["cache-control"], /no-store/);
  for (const response of [auditJson, await page.request.get(page.url()), await page.request.get(origin)]) {
    const payload = await response.text();
    assert.ok(!payload.includes(privateMarker) && !payload.includes("synthetic_audit_operator"));
    assert.ok(!payload.includes(changedPassword));
    if (response !== auditJson) assert.ok(!payload.includes("Staff identity confirmed"));
  }
  await admin.query(`UPDATE rt_access.session_assurance a SET reauth_at=now()-interval '4 minutes 55 seconds'
    FROM rt_auth.session s JOIN rt_auth."user" u ON u.id=s."userId"
    WHERE a.session_id=s.id AND u.email=$1`, ["browser@example.test"]);
  await page.reload();
  await page.getByRole("button", { name: "View recent events" }).click();
  await auditTable.waitFor();
  await page.getByText("Your five-minute access window has expired.").waitFor({ timeout: 10000 });
  assert.equal(await auditTable.count(), 0);
  assert.equal((await auditRead()).status(), 403);
  await confirmAudit();
  await admin.query("DELETE FROM rt_access.role_permissions WHERE role='admin' AND permission='security.audit.read'");
  try {
    const removed = await auditRead();
    assert.equal(removed.status(), 403);
    assert.equal(Object.hasOwn(await removed.json(), "events"), false);
    await expectStaffRoute("/admin/security-audit", 404);
    await expectStaffRoute("/admin", 200);
    await page.getByText("Security audit access is no longer available for this session.").waitFor({ timeout: 15000 });
    assert.equal(await auditTable.count(), 0);
  } finally {
    await admin.query("INSERT INTO rt_access.role_permissions VALUES ('admin','security.audit.read')");
  }
  await page.getByRole("button", { name: "Sign Out", exact: true }).click();
  await page.waitForURL(origin + "/sign-in");
  await expectAdminDenied();
  await changeAccess("set-role", "browser@example.test", "moderator");
  await staffSignIn();
  await page.goto(origin + "/account");
  const deletion = page.getByRole("region", { name: "Delete Account" });
  await deletion.getByText(/You cannot undo it/).waitFor();
  await deletion.getByLabel("Current password").fill(changedPassword);
  await deletion.getByLabel("Authenticator code").fill(await otpCode(key));
  await deletion.getByLabel("Type DELETE to confirm").fill("DELETE");
  await deletion.getByRole("button", { name: "Permanently delete account" }).click();
  await page.getByRole("status").getByText("Your account has been deleted.", { exact: true }).waitFor();
  await page.getByRole("navigation", { name: "Account" }).getByRole("link", { name: "Sign In", exact: true }).waitFor();
  assert.deepEqual(await context.cookies(), []);
  assert.ok(requestUrls.every(url => !url.includes(verificationToken(recovery.url)) && !url.includes(newPassword)));
  await t.test("public building feedback is private, fresh, pageable and load tested", async publicTest => {
    await checkPublicBuildingFeedback(publicTest, admin, page, origin);
  });
  assertFinalUiAccessibility();
}

async function checkBrowserAssignments({ page, admin, residency, staffConsole, reviewerId, password, key }) {
  const candidates = ["one", "two", "conflict"].map(name => ({ id: randomUUID(), email: "assignment-" + name + "@example.test" }));
  const [first, second, conflicted] = candidates;
  for (const person of candidates) {
    await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified","twoFactorEnabled")
      VALUES ($1,'',$2,true,true)`, [person.id, person.email]);
    await admin.query("UPDATE rt_access.principals SET role='moderator' WHERE user_id=$1", [person.id]);
    await residency.grant(person.email);
  }
  const building = await seedResidencyBuilding(admin);
  await admin.query("INSERT INTO rt_reviews.staff_building_conflicts VALUES ($1,$2)", [conflicted.id, building]);
  const applicant = randomUUID();
  await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified") VALUES ($1,'',$1 || '@example.test',true)`, [applicant]);
  await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
    VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [applicant]);
  const caseId = (await residency.pool(false).query(`
    SELECT rt_residency.begin_application($1,$2,'current',NULL,'lease','independent_record') AS id
  `, [applicant, syntheticBin])).rows[0].id;
  const documentId = await (await residency.files()).upload(applicant, caseId, syntheticPng);
  await residency.pool(false).query("SELECT rt_residency.submit_application($1,$2)", [applicant, caseId]);
  const session = (await admin.query('SELECT id FROM rt_auth.session WHERE "userId"=$1', [reviewerId])).rows[0].id;
  await assert.rejects(staffConsole.query("SELECT * FROM rt_residency.assignment_queue($1,'unassigned','any','any',1)", [session]),
    { code: "42501" });
  await residency.grant("browser@example.test", "residency.assign");
  const route = origin + "/admin/residency-assignments";
  const api = origin + "/api/residency/assignment";
  const post = (reviewer, revision) => page.request.post(api, {
    headers: { Origin: origin }, data: { caseId, reviewer, revision, reason: "workload" },
  });
  const metrics = (await staffConsole.query("SELECT * FROM rt_residency.distribution_metrics($1)", [session])).rows;
  const visible = (await staffConsole.query("SELECT * FROM rt_residency.assignment_queue($1,'unassigned','any','any',1)", [session])).rows;
  const originallyFree = visible.find(item => item.case_id === caseId);
  assert.equal(originallyFree.assigned, false);
  assert.ok(originallyFree.revision);
  const readVersion = async id => (await admin.query(
    "SELECT revision FROM rt_residency.assignment_versions WHERE case_id=$1", [id],
  )).rows[0].revision;
  assert.equal(Number(metrics.find(item => item.metric === "unassigned").total), visible.length);
  await page.goto(origin + "/admin");
  await page.getByRole("link", { name: "Unassigned residency cases", exact: true }).waitFor();
  await admin.query("REVOKE EXECUTE ON FUNCTION rt_reviews.queue_metrics(text,text) FROM renttruth_review_moderator");
  try {
    await page.reload();
    await page.getByText("Some queue metrics are temporarily unavailable.", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Unassigned residency cases", exact: true }).waitFor();
  } finally {
    await admin.query("GRANT EXECUTE ON FUNCTION rt_reviews.queue_metrics(text,text) TO renttruth_review_moderator");
  }
  const sqlChange = "SELECT rt_residency.change_web_assignment($1,$2,$3,$4,'workload')";
  assert.equal((await post(first.id, originallyFree.revision)).status(), 403);
  await assert.rejects(staffConsole.query(sqlChange, [session, caseId, first.id, null]), { code: "RT016" });
  await assert.rejects(staffConsole.query("SELECT * FROM rt_access.staff_directory($1,'any','any',1)", [session]), { code: "42501" });
  const queue = await page.goto(route);
  assert.equal(queue.status(), 200);
  assert.match(queue.headers()["cache-control"], /no-store/);
  const html = await queue.text();
  for (const value of [applicant, documentId, conflicted.email]) assert.ok(!html.includes(value));
  const row = page.getByRole("article").filter({ hasText: "Case " + caseId.slice(0, 8) });
  await row.getByRole("heading", { name: "999 Synthetic Example Way", exact: true }).waitFor();
  await row.getByText(/BIN 1000099/).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await row.locator("option").filter({ hasText: /browser@example.test|assignment-conflict@example.test/ }).count(), 0);
  assert.equal(await row.getByRole("button", { name: "Review change", exact: true }).isDisabled(), true);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Authenticator code", { exact: true }).fill(await otpCode(key));
  await page.getByRole("button", { name: "Confirm identity", exact: true }).click();
  await page.getByText("Identity confirmed.", { exact: true }).waitFor();
  assert.equal((await post(reviewerId, originallyFree.revision)).status(), 403);
  assert.equal((await post(conflicted.id, originallyFree.revision)).status(), 403);

  async function submitChange(value, message) {
    await row.getByLabel("Assignment change").selectOption(value);
    await row.getByLabel("Reason", { exact: true }).selectOption("workload");
    await row.getByRole("button", { name: "Review change", exact: true }).click();
    await page.getByRole("button", { name: "Confirm change", exact: true }).click();
    await page.getByText(message, { exact: true }).waitFor();
  }
  await submitChange(first.id, "Reviewer assigned.");
  await page.getByRole("link", { name: "Assigned", exact: true }).click();
  await row.getByText("Reviewer: " + first.email).waitFor();
  const before = await readVersion(caseId);
  await submitChange(second.id, "Reviewer reassigned.");
  await row.getByText("Reviewer: " + second.email).waitFor();
  assert.equal((await post(null, before)).status(), 409);
  await submitChange(":remove", "Assignment removed.");
  await row.waitFor({ state: "detached" });
  const freeAgain = await readVersion(caseId);
  assert.notEqual(freeAgain, originallyFree.revision);
  const stale = await post(first.id, originallyFree.revision);
  assert.equal(stale.status(), 409);
  assert.match((await stale.json()).message, /Refresh the queue/);
  assert.equal((await post(first.id, null)).status(), 400);
  await page.getByRole("link", { name: "History", exact: true }).click();
  await page.getByRole("heading", { name: "Reviewer recused", exact: true }).first().waitFor();
  await page.getByRole("heading", { name: "Reviewer reassigned", exact: true }).first().waitFor();
  assert.equal(await page.getByText(/document issued|file operations disabled/i).count(), 0);
  const raced = await Promise.all([post(first.id, freeAgain), post(second.id, freeAgain)]);
  assert.deepEqual(raced.map(response => response.status()).sort(), [200, 409]);
  const initialReviewer = (await admin.query("SELECT user_id FROM rt_access.residency_assignments WHERE case_id=$1", [caseId])).rows[0].user_id;
  await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
    VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [initialReviewer]);
  await admin.query("INSERT INTO rt_access.session_assurance(session_id,method) VALUES ($1,'totp')", [initialReviewer]);
  await residency.pool(true).query("SELECT rt_residency.review_application($1,$2,'refused','identity_link',false)",
    [initialReviewer, caseId]);
  const appeal = (await residency.pool(false).query("SELECT rt_residency.appeal_application($1,$2) AS id", [applicant, caseId])).rows[0].id;
  const appeals = await staffConsole.query("SELECT * FROM rt_residency.assignment_queue($1,'unassigned','appeal','submitted',1)", [session]);
  const eligible = appeals.rows.find(item => item.case_id === appeal).candidates;
  assert.ok(!eligible.some(person => person.id === initialReviewer || person.id === conflicted.id || person.id === reviewerId));
  await assert.rejects(staffConsole.query(sqlChange, [session, appeal, initialReviewer, await readVersion(appeal)]), { code: "42501" });
  await admin.query("UPDATE rt_access.session_assurance SET assignment_reauth_at=now()-interval '5 minutes' WHERE session_id=$1", [session]);
  assert.equal((await post(second.id, await readVersion(caseId))).status(), 403);
  await assert.rejects(staffConsole.query(sqlChange, [session, caseId, second.id, null]), { code: "RT016" });
  assert.equal((await page.request.get(origin + "/admin/security-audit")).status(), 404);
  for (const id of [applicant, ...candidates.map(person => person.id)]) await admin.query("SELECT rt_access.purge_identity($1)", [id]);
}
