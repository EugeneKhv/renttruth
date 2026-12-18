import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const tool = new URL("../scripts/ops/publication-plan-tool.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const applyScript = new URL("../scripts/ops/apply-publication-plan.sh", import.meta.url);
const restoreScript = new URL("../scripts/ops/verify-backup-restore.sh", import.meta.url);

function run(args, { input, env } = {}) {
  return spawnSync(process.execPath, [tool, ...args], {
    input, encoding: "utf8", env: { ...process.env, RENTTRUTH_PUBLICATION_DATABASE_URL: "", ...env },
  });
}
const sha = text => createHash("sha256").update(text).digest("hex");

async function makePlan(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), "renttruth-ops-test-"));
  const ids = Array.from({ length: 7 }, () => randomUUID());
  const excludedIds = [randomUUID(), randomUUID(), randomUUID()];
  const candidates = ids.map((buildingId, index) => JSON.stringify({ ordinal: String(index + 1), buildingId, bin: `100000${index}` }) + "\n").join("");
  const excluded = [
    JSON.stringify({ ordinal: "1", buildingId: excludedIds[0], bin: null, reasons: ["no_address"] }) + "\n",
    JSON.stringify({ ordinal: "2", buildingId: excludedIds[1], bin: "1000100", reasons: ["no_address", "import_issue:invalid_bbl"] }) + "\n",
    JSON.stringify({ ordinal: "3", buildingId: excludedIds[2], bin: "1000101", reasons: ["import_issue:invalid_bbl"] }) + "\n",
  ].join("");
  const plan = {
    formatVersion: 2, rulesVersion: 2, planId: randomUUID(), action: "publish", targetDatabase: "renttruth_prod",
    importRunId: randomUUID(), importSnapshotSha256: "a".repeat(64), sourceVersion: "5", publicationVersion: "0",
    generatedAt: "2026-12-18T00:00:00.000Z", expiresAt: "2026-12-19T00:00:00.000Z", limit: 3,
    candidates: ids.slice(0, 3).map((buildingId, index) => ({
      buildingId, bin: `100000${index}`, expectedPublishedAt: null, stateSha256: "b".repeat(64),
    })),
    candidateCount: 7, excludedCount: 3, exclusionReasons: { no_address: 2, "import_issue:invalid_bbl": 2 },
    candidateListSha256: sha(candidates), excludedListSha256: sha(excluded), deferred: 4, count: 3, sha256: "c".repeat(64),
    ...overrides,
  };
  const path = join(dir, "plan.json");
  await writeFile(path, JSON.stringify(plan, null, 2));
  await writeFile(`${path}.candidates.ndjson`, candidates);
  await writeFile(`${path}.excluded.ndjson`, excluded);
  return { dir, path, plan, candidates, excluded };
}

test("plan tool summarises a valid plan and verifies its sidecar files", async t => {
  const { dir, path } = await makePlan();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const summary = run(["summary", path]);
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /^total_batches=3$/m);
  assert.match(summary.stdout, /^candidate_count=7$/m);
  assert.match(summary.stdout, /^expires_at_epoch=\d+$/m);
  const verified = run(["verify-files", path]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /^candidates=7$/m);
  assert.match(verified.stdout, /^excluded=3$/m);
});

test("plan tool rejects tampered, truncated or inconsistent plan files", async t => {
  const cases = [
    ["candidate list changed", async ({ path, candidates }) => writeFile(`${path}.candidates.ndjson`, candidates.replace("100000", "200000")), /SHA-256/],
    ["excluded list changed", async ({ path, excluded }) => writeFile(`${path}.excluded.ndjson`, excluded.replace("no_address", "no_addres")), /SHA-256/],
    ["candidate list truncated", async ({ path, candidates, plan }) => {
      const cut = candidates.split("\n").slice(0, 6).join("\n") + "\n";
      await writeFile(`${path}.candidates.ndjson`, cut);
      await writeFile(path, JSON.stringify({ ...plan, candidateListSha256: sha(cut) }, null, 2));
    }, /6 lines/],
    ["reason counts differ", null, /reason counts/],
  ];
  for (const [name, mutate, message] of cases) {
    const made = name === "reason counts differ"
      ? await makePlan({ exclusionReasons: { no_address: 3, "import_issue:invalid_bbl": 2 } })
      : await makePlan();
    t.after(() => rm(made.dir, { recursive: true, force: true }));
    if (mutate) await mutate(made);
    const result = run(["verify-files", made.path]);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, message, name);
  }
  const malformed = await makePlan({ rulesVersion: 3 });
  t.after(() => rm(malformed.dir, { recursive: true, force: true }));
  assert.match(run(["summary", malformed.path]).stderr, /not a valid catalog publication plan/);
});

test("plan tool accepts only loopback publication URLs and never prints the password", () => {
  const url = "postgresql://operator:p%40ss%2Fword@127.0.0.1:5432/renttruth_prod";
  const info = run(["db-info"], { env: { RENTTRUTH_PUBLICATION_DATABASE_URL: url } });
  assert.equal(info.status, 0, info.stderr);
  assert.deepEqual(Object.fromEntries(info.stdout.trim().split("\n").map(line => line.split("="))),
    { host: "127.0.0.1", port: "5432", database: "renttruth_prod", user: "operator" });
  assert.ok(!info.stdout.includes("ss") && !info.stdout.includes("word"));
  assert.equal(run(["db-password"], { env: { RENTTRUTH_PUBLICATION_DATABASE_URL: url } }).stdout, "p@ss/word");
  for (const bad of [
    "postgresql://operator:x@10.0.0.5:5432/db", "postgresql://operator:x@localhost:5432/db",
    "postgresql://operator:x@127.0.0.1:5432/db?sslmode=disable", "mysql://operator:x@127.0.0.1/db",
    "postgresql://127.0.0.1:5432/db", "postgresql://operator:x@127.0.0.1:5432/",
  ]) {
    const result = run(["db-info"], { env: { RENTTRUTH_PUBLICATION_DATABASE_URL: bad } });
    assert.notEqual(result.status, 0, bad);
    assert.ok(!result.stderr.includes(":x@"), "an error message must not repeat the URL");
  }
  assert.notEqual(run(["db-info"]).status, 0);
});

test("plan tool finds every role named in a schema dump and parses CLI results strictly", () => {
  const sql = `
--
-- Name: x; Type: POLICY
CREATE POLICY readers ON public.buildings FOR SELECT TO anon, authenticated USING (true);
ALTER FUNCTION catalog_import.f() OWNER TO renttruth_catalog_publisher;
GRANT SELECT ON TABLE public.buildings TO renttruth_catalog_reader;
REVOKE ALL ON FUNCTION catalog_import.f() FROM PUBLIC, "Mixed_Role";
ALTER DEFAULT PRIVILEGES FOR ROLE rt_owner IN SCHEMA public GRANT SELECT ON TABLES TO rt_reader;
ALTER TABLE public.buildings OWNER TO postgres;
`;
  const roles = run(["roles-from-sql"], { input: sql }).stdout.trim().split("\n");
  assert.deepEqual(roles, ["Mixed_Role", "anon", "authenticated", "renttruth_catalog_publisher",
    "renttruth_catalog_reader", "rt_owner", "rt_reader"]);

  const planId = randomUUID();
  const status = run(["parse-status"], { input: `{"planId":"${planId}","status":"applying","nextBatch":4}\n` });
  assert.match(status.stdout, /^status=applying$/m);
  assert.match(status.stdout, /^nextBatch=4$/m);
  const applied = run(["parse-apply"], { input: JSON.stringify({
    status: "applying", operationId: randomUUID(), planId, appliedBatch: 3, count: 500, nextBatch: 4,
  }, null, 2) });
  assert.equal(applied.status, 0, applied.stderr);
  assert.notEqual(run(["parse-apply"], { input: `{"planId":"${planId}","status":"applying","nextBatch":4}` }).status, 0);
  assert.notEqual(run(["parse-status"], { input: "Error: boom" }).status, 0);
});

const bash = spawnSync("bash", ["--version"], { encoding: "utf8" });
test("operations scripts are LF-only, parse in bash, and refuse unsafe invocations", {
  skip: bash.status === 0 ? false : "bash is not available",
}, async () => {
  for (const url of [applyScript, restoreScript]) {
    const text = await readFile(url, "utf8");
    assert.ok(text.startsWith("#!/usr/bin/env bash\n"), `${url.pathname} needs a bash shebang`);
    assert.ok(!text.includes("\r"), `${url.pathname} must use LF line endings`);
    assert.match(text, /set -Eeuo pipefail/);
    assert.ok(!/\bset -[a-z]*x/.test(text), "tracing could leak secrets");
    const path = url.pathname.replace(/^\/([A-Za-z]:)/, "$1");
    assert.equal(spawnSync("bash", ["-n", path], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("bash", [path, "--help"], { encoding: "utf8" }).status, 0);
    const unknown = spawnSync("bash", [path, "--definitely-unknown"], { encoding: "utf8" });
    assert.equal(unknown.status, 2);
  }
  const apply = applyScript.pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const noPlan = spawnSync("bash", [apply], { encoding: "utf8" });
  assert.equal(noPlan.status, 2);
  assert.match(noPlan.stderr, /--plan FILE is required/);
});
