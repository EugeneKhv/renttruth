#!/usr/bin/env node
// Helper for scripts/ops/apply-publication-plan.sh and scripts/ops/verify-backup-restore.sh.
// It only reads files, standard input and the environment, never opens a network connection, and never prints
// a database URL or password. Output is plain "key=value" lines or a single message, so shell scripts do not
// need jq and never evaluate untrusted text.
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_BATCH_SIZE = 5000;
const RULES_VERSION = 2;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function readPlan(path) {
  let plan;
  try {
    plan = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`Cannot read the plan file: ${error instanceof Error ? error.message : "invalid JSON"}`);
  }
  const integer = value => Number.isSafeInteger(value) && value >= 0;
  if (!plan || plan.formatVersion !== 2 || plan.rulesVersion !== RULES_VERSION ||
      !UUID.test(plan.planId) || !["publish", "unpublish"].includes(plan.action) ||
      typeof plan.targetDatabase !== "string" || !/^[A-Za-z0-9_]{1,63}$/.test(plan.targetDatabase) ||
      !SHA256.test(plan.sha256) || !SHA256.test(plan.candidateListSha256) || !SHA256.test(plan.excludedListSha256) ||
      !integer(plan.limit) || plan.limit < 1 || plan.limit > MAX_BATCH_SIZE ||
      !integer(plan.candidateCount) || !integer(plan.excludedCount) || !integer(plan.count) ||
      plan.count > plan.limit || !Array.isArray(plan.candidates) || plan.candidates.length !== plan.count ||
      !Number.isFinite(Date.parse(plan.expiresAt)) || !Number.isFinite(Date.parse(plan.generatedAt)) ||
      typeof plan.exclusionReasons !== "object" || plan.exclusionReasons === null) {
    fail("The file is not a valid catalog publication plan (format 2, rules 2)");
  }
  return plan;
}

async function lines(path, handler) {
  const reader = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  let number = 0;
  for await (const line of reader) handler(line, ++number);
  return number;
}

async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function summary(path) {
  const plan = readPlan(path);
  const batches = Math.ceil(plan.candidateCount / plan.limit);
  const out = {
    plan_id: plan.planId,
    action: plan.action,
    target_database: plan.targetDatabase,
    sha256: plan.sha256,
    candidate_count: plan.candidateCount,
    excluded_count: plan.excludedCount,
    limit: plan.limit,
    total_batches: batches,
    expires_at_epoch: Math.floor(Date.parse(plan.expiresAt) / 1000),
    generated_at: plan.generatedAt,
    expires_at: plan.expiresAt,
    candidate_list_sha256: plan.candidateListSha256,
    excluded_list_sha256: plan.excludedListSha256,
  };
  for (const [key, value] of Object.entries(out)) console.log(`${key}=${value}`);
}

async function verifyFiles(path) {
  const plan = readPlan(path);
  const candidatesPath = `${path}.candidates.ndjson`;
  const excludedPath = `${path}.excluded.ndjson`;
  for (const file of [candidatesPath, excludedPath]) {
    const mode = statSync(file).mode;
    if (process.platform !== "win32" && (mode & 0o022) !== 0) fail(`${file} must not be group or world writable`);
  }
  const candidateSha = await fileSha256(candidatesPath);
  const excludedSha = await fileSha256(excludedPath);
  if (candidateSha !== plan.candidateListSha256) fail("Candidate list SHA-256 does not match the plan");
  if (excludedSha !== plan.excludedListSha256) fail("Excluded list SHA-256 does not match the plan");

  let expectedOrdinal = 1;
  const firstBatch = [];
  const seen = new Set();
  const candidateLines = await lines(candidatesPath, (line, number) => {
    let entry;
    try { entry = JSON.parse(line); } catch { fail(`Candidate list line ${number} is not JSON`); }
    if (String(entry.ordinal) !== String(expectedOrdinal) || !UUID.test(entry.buildingId) || seen.has(entry.buildingId)) {
      fail(`Candidate list line ${number} is out of order, malformed or duplicated`);
    }
    seen.add(entry.buildingId);
    if (firstBatch.length < plan.count) firstBatch.push(entry.buildingId);
    expectedOrdinal += 1;
  });
  if (candidateLines !== plan.candidateCount) {
    fail(`Candidate list has ${candidateLines} lines, the plan expects ${plan.candidateCount}`);
  }
  plan.candidates.forEach((candidate, index) => {
    if (candidate.buildingId !== firstBatch[index]) fail("The first batch in the plan differs from the candidate list");
  });

  const reasons = {};
  const excludedIds = new Set();
  const excludedLines = await lines(excludedPath, (line, number) => {
    let entry;
    try { entry = JSON.parse(line); } catch { fail(`Excluded list line ${number} is not JSON`); }
    if (!UUID.test(entry.buildingId) || !Array.isArray(entry.reasons) || !entry.reasons.length ||
        seen.has(entry.buildingId) || excludedIds.has(entry.buildingId)) {
      fail(`Excluded list line ${number} is malformed, duplicated, or overlaps the candidates`);
    }
    excludedIds.add(entry.buildingId);
    for (const reason of entry.reasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
  });
  if (excludedLines !== plan.excludedCount) {
    fail(`Excluded list has ${excludedLines} lines, the plan expects ${plan.excludedCount}`);
  }
  const expected = JSON.stringify(Object.entries(plan.exclusionReasons).sort(([a], [b]) => a.localeCompare(b)));
  const actual = JSON.stringify(Object.entries(reasons).sort(([a], [b]) => a.localeCompare(b)));
  if (expected !== actual) fail("Exclusion reason counts in the plan differ from the excluded list");
  console.log(`candidates=${candidateLines}`);
  console.log(`excluded=${excludedLines}`);
  console.log(`candidate_list_sha256=${candidateSha}`);
  console.log(`excluded_list_sha256=${excludedSha}`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function parseJsonOutput(kind) {
  const text = await readStdin();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  let value;
  try { value = JSON.parse(text.slice(start, end + 1)); } catch { fail("The CLI did not return JSON"); }
  const need = kind === "status" ? ["planId", "status", "nextBatch"]
    : ["planId", "status", "operationId", "appliedBatch", "count", "nextBatch"];
  for (const key of need) if (value[key] === undefined || value[key] === null) fail(`The CLI result lacks ${key}`);
  if (!UUID.test(value.planId) || !/^[a-z]+$/.test(value.status) || !Number.isSafeInteger(Number(value.nextBatch))) {
    fail("The CLI result has unexpected values");
  }
  if (kind === "apply" && (!UUID.test(value.operationId) || !Number.isSafeInteger(Number(value.appliedBatch)) ||
      !Number.isSafeInteger(Number(value.count)))) {
    fail("The CLI apply result has unexpected values");
  }
  for (const key of need) console.log(`${key}=${value[key]}`);
}

// Reads RENTTRUTH_PUBLICATION_DATABASE_URL from the environment or an owner-only file and prints only
// non-secret facts. With "url", prints the URL itself (for the caller's variable, never to a log).
function databaseUrl(source, fileArgument, printMode) {
  let value = process.env.RENTTRUTH_PUBLICATION_DATABASE_URL;
  if (source === "file") {
    const stat = statSync(fileArgument);
    if (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid())) {
      fail("The environment file must be owned by the current user with mode 600 or 400");
    }
    const match = readFileSync(fileArgument, "utf8").split(/\r?\n/)
      .map(line => /^\s*(?:export\s+)?RENTTRUTH_PUBLICATION_DATABASE_URL\s*=\s*(.*?)\s*$/.exec(line)).find(Boolean);
    if (!match) fail("The environment file does not define RENTTRUTH_PUBLICATION_DATABASE_URL");
    value = match[1].replace(/^(['"])(.*)\1$/, "$2");
  }
  if (!value) fail("Set RENTTRUTH_PUBLICATION_DATABASE_URL (environment or --env-file)");
  let url;
  try { url = new URL(value); } catch { fail("RENTTRUTH_PUBLICATION_DATABASE_URL is not a valid URL"); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.search || url.hash ||
      !["127.0.0.1", "::1"].includes(host)) {
    fail("The publication URL must be a postgresql:// URL with a numeric loopback host and no parameters");
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!database || !url.username) fail("The publication URL needs a database and an operator login");
  if (printMode === "url") { process.stdout.write(value); return; }
  if (printMode === "password") { process.stdout.write(decodeURIComponent(url.password)); return; }
  console.log(`host=${host}`);
  console.log(`port=${url.port || "5432"}`);
  console.log(`database=${database}`);
  console.log(`user=${decodeURIComponent(url.username)}`);
}

// Role names referenced by a schema-only SQL script (standard input), one per line. Used to create
// placeholder roles when a backup has no roles file.
async function rolesFromSql() {
  const text = (await readStdin()).replace(/^--.*$/gm, "");
  const reserved = new Set(["public", "current_user", "session_user", "current_role", "postgres", "all", "none",
    "select", "insert", "update", "delete", "truncate", "references", "trigger", "usage", "create", "execute",
    "connect", "temporary", "temp", "maintain", "set", "alter", "system", "on", "to", "from", "with", "grant",
    "option", "granted", "by", "for", "in", "schema", "role", "admin", "inherit"]);
  const roles = new Set();
  const ident = '(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))';
  const add = (quoted, plain) => {
    const name = quoted ?? plain;
    if (name && !reserved.has(name.toLowerCase())) roles.add(name);
  };
  const lists = [];
  for (const statement of text.split(/;\s*\n/)) {
    const flat = statement.replace(/\s+/g, " ");
    let match;
    if ((match = /\bOWNER TO ([^;]+)$/i.exec(flat))) lists.push(match[1]);
    if (/^\s*(GRANT|REVOKE|ALTER DEFAULT PRIVILEGES)\b/i.test(flat)) {
      const to = /\b(?:TO|FROM) (.+?)(?: WITH GRANT OPTION| GRANTED BY .*)?$/i.exec(flat);
      if (to) lists.push(to[1]);
      const forRole = /\bFOR ROLE ([^ ]+)/i.exec(flat);
      if (forRole) lists.push(forRole[1]);
    }
    if (/^\s*CREATE POLICY\b/i.test(flat)) {
      const to = /\bTO (.+?)(?: USING| WITH CHECK|$)/i.exec(flat);
      if (to) lists.push(to[1]);
    }
  }
  for (const list of lists) {
    for (const part of list.split(",")) {
      const match = new RegExp(`^\\s*${ident}\\s*$`).exec(part);
      if (match) add(match[1], match[2]);
    }
  }
  for (const role of [...roles].sort()) {
    if (!/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(role)) fail("Unsupported role name in the dump");
    console.log(role);
  }
}

const [command, argument] = process.argv.slice(2);
switch (command) {
  case "summary": summary(argument); break;
  case "verify-files": await verifyFiles(argument); break;
  case "parse-status": await parseJsonOutput("status"); break;
  case "parse-apply": await parseJsonOutput("apply"); break;
  case "db-info": databaseUrl(argument ? "file" : "env", argument, "info"); break;
  case "db-url": databaseUrl(argument ? "file" : "env", argument, "url"); break;
  case "db-password": databaseUrl(argument ? "file" : "env", argument, "password"); break;
  case "roles-from-sql": await rolesFromSql(); break;
  default: fail("Usage: publication-plan-tool.mjs summary|verify-files|parse-status|parse-apply|db-info|db-url|db-password|roles-from-sql");
}
