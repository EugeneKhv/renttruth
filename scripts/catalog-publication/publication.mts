import { createHash, randomUUID } from "node:crypto";
import type { WriteStream } from "node:fs";
import { open, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";
import { importLockSql } from "../building-import/watermarks.mts";

export const RULES_VERSION = 2;
export const DEFAULT_BATCH_SIZE = 500;
export const MAX_BATCH_SIZE = 5000;
export const MIN_POSTGRES_VERSION_NUM = 180006;
export const MAX_POSTGRES_VERSION_NUM_EXCLUSIVE = 190000;

// `server_version_num` is major * 10000 + minor for PostgreSQL 10 and later. A beta or release candidate of
// 18 reports 180000, so the lower bound also excludes pre-release servers.
export function isSupportedPostgresVersion(value: unknown): boolean {
  const versionNum = typeof value === "string" && /^[0-9]{6}$/.test(value) ? Number(value) : value;
  return typeof versionNum === "number" && Number.isInteger(versionNum) &&
    versionNum >= MIN_POSTGRES_VERSION_NUM && versionNum < MAX_POSTGRES_VERSION_NUM_EXCLUSIVE;
}
const CANDIDATE_PAGE_SIZE = 500;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Queryable = {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};
type Action = "publish" | "unpublish";
type Candidate = {
  buildingId: string;
  bin: string | null;
  expectedPublishedAt: string | null;
  stateSha256: string;
};
type ExclusionSummary = Record<string, number>;
type Plan = {
  formatVersion: 2;
  rulesVersion: number;
  planId: string;
  action: Action;
  targetDatabase: string;
  importRunId: string;
  importSnapshotSha256: string;
  sourceVersion: string;
  publicationVersion: string;
  generatedAt: string;
  expiresAt: string;
  limit: number;
  candidates: Candidate[];
  candidateCount: number;
  excludedCount: number;
  exclusionReasons: ExclusionSummary;
  candidateListPath?: string;
  excludedListPath?: string;
  candidateListSha256: string;
  excludedListSha256: string;
  deferred: number;
  count: number;
  compensatesOperationId?: string;
  sha256: string;
};
type PlanOutputPaths = { plan?: string; candidates?: string; excluded?: string };
type SnapshotRow = {
  ordinal: unknown;
  candidate_ordinal: unknown;
  building_id: unknown;
  bin: unknown;
  eligible: unknown;
  exclusion_reasons: unknown;
  expected_published_at: unknown;
};

const blockingIssues = new Set([
  "conflicting_bin",
  "duplicate_doitt_id",
  "invalid_bin",
  "invalid_doitt_id",
  "invalid_bbl",
  "conflicting_bbl",
  "conflicting_zip",
  "conflicting_borough",
  "matched_by_bin_only",
  "conflicting_point_records",
  "point_bin_mismatch",
  "conflicting_point_identifiers",
]);
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function stable(value: unknown): Json {
  if (value instanceof Date) return value.toISOString();
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value !== "object") throw new Error("Cannot fingerprint non-JSON catalog data");
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, stable(item)]));
}

function sha256(value: unknown) {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

function list(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> =>
    typeof item === "object" && item !== null && !Array.isArray(item));
}

export function legacyEligibility(
  row: Record<string, unknown>,
  latestRunId: string,
  latestSnapshot: string,
) {
  const reasons = new Set<string>();
  const bin = typeof row.bin === "string" ? row.bin : null;
  if (!bin || !/^[1-5][0-7][0-9]{5}$/.test(bin) || bin.slice(1) === "000000") reasons.add("invalid_or_missing_bin");
  if (row.bin_verified_at === null || row.bin_verified_at === undefined) reasons.add("unverified_bin");
  if (row.bin_source_name !== "NYC BUILDING (5zhs-2jue)" || !row.bin_source_record_id) {
    reasons.add("bin_source_not_attested");
  }
  if (row.evidence_bin !== bin) reasons.add("evidence_bin_mismatch");
  if (!row.evidence_run_id) reasons.add("missing_import_evidence");
  if (row.evidence_run_id !== latestRunId || row.evidence_snapshot_sha256 !== latestSnapshot ||
      row.evidence_rules_version !== 3) reasons.add("stale_or_unsupported_import_evidence");

  const expectedAddresses = list(row.expected_addresses);
  const actualAddresses = list(row.current_addresses);
  if (!actualAddresses.length) reasons.add("no_address");
  if (JSON.stringify(stable(expectedAddresses)) !== JSON.stringify(stable(actualAddresses))) {
    reasons.add("address_set_changed_since_import");
  }
  if (Number(row.verified_address_count) !== actualAddresses.length) reasons.add("address_not_fully_verified");
  if (actualAddresses.some(address => address.sourceName !== "NYC PAD (bc8t-ecyu)")) {
    reasons.add("address_source_not_attested");
  }
  if (actualAddresses.some(address => address.sourceRecordId !== null)) {
    reasons.add("address_provenance_changed_since_import");
  }
  if (actualAddresses.some(address =>
    typeof address.houseNumber !== "string" || !address.houseNumber.trim() ||
    typeof address.streetName !== "string" || !address.streetName.trim() ||
    typeof address.boroughCode !== "number" || !Number.isInteger(address.boroughCode))) {
    reasons.add("invalid_address");
  }

  const expectedIdentifiers = list(row.expected_identifiers);
  const actualIdentifiers = list(row.current_identifiers);
  if (JSON.stringify(stable(expectedIdentifiers)) !== JSON.stringify(stable(actualIdentifiers))) {
    reasons.add("identifier_set_changed_since_import");
  }
  const issues = list(row.issues);
  for (const issue of issues) {
    if (typeof issue.reason === "string" && blockingIssues.has(issue.reason)) {
      reasons.add(`import_issue:${issue.reason}`);
    }
  }
  if (row.latitude !== null && row.longitude !== null &&
      (typeof row.latitude !== "number" || typeof row.longitude !== "number")) reasons.add("invalid_coordinates");
  return [...reasons].sort();
}

export const publicationCandidatesSql = `
  SELECT building.id::text AS building_id, building.published_at::text AS published_at,
    building.latitude, building.longitude, building.source_name, building.source_record_id,
    building.source_updated_at, building.retrieved_at,
    bin.identifier_value AS bin, bin.verified_at AS bin_verified_at,
    bin.source_name AS bin_source_name, bin.source_record_id AS bin_source_record_id,
    evidence.bin AS evidence_bin,
    evidence.import_run_id::text AS evidence_run_id, evidence.rules_version AS evidence_rules_version,
    evidence.snapshot_sha256 AS evidence_snapshot_sha256,
    evidence.expected_addresses, evidence.expected_identifiers, evidence.issues,
    evidence.verified_address_count,
    coalesce(addresses.rows, '[]'::jsonb) AS current_addresses,
    coalesce(identifiers.rows, '[]'::jsonb) AS current_identifiers,
    coalesce(identifiers.details, '[]'::jsonb) AS identifier_details
  FROM public.buildings building
  LEFT JOIN public.building_identifiers bin
    ON bin.building_id = building.id AND bin.identifier_type = 'bin'
  LEFT JOIN catalog_import.building_publication_evidence evidence
    ON evidence.building_id = building.id
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object(
      'boroughCode', address.borough_code,
      'houseNumber', address.house_number,
      'streetName', address.street_name,
      'postalCode', address.postal_code,
      'sourceName', address.source_name,
      'sourceRecordId', address.source_record_id,
      'sourceUpdatedAt', address.source_updated_at
    ) ORDER BY address.borough_code, address.normalized_house_number,
      address.normalized_street_name, address.postal_code NULLS LAST, address.id) AS rows
    FROM public.building_addresses address
    WHERE address.building_id = building.id
  ) addresses ON true
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object(
      'identifierType', identifier.identifier_type,
      'identifierValue', identifier.identifier_value,
      'sourceName', identifier.source_name,
      'sourceRecordId', identifier.source_record_id,
      'sourceUpdatedAt', identifier.source_updated_at
    ) ORDER BY identifier.identifier_type) AS rows,
    jsonb_agg(jsonb_build_object(
      'identifierType', identifier.identifier_type,
      'identifierValue', identifier.identifier_value,
      'sourceName', identifier.source_name,
      'sourceRecordId', identifier.source_record_id,
      'sourceUpdatedAt', identifier.source_updated_at,
      'verifiedAt', identifier.verified_at
    ) ORDER BY identifier.identifier_type) AS details
    FROM public.building_identifiers identifier
    WHERE identifier.building_id = building.id
  ) identifiers ON true
  WHERE ($1::uuid IS NULL OR building.id > $1::uuid)
    AND building.id = ANY($3::uuid[])
  ORDER BY building.id
  LIMIT $2
`;

async function* candidateRows(connection: Queryable, buildingIds: string[]) {
  if (!buildingIds.length || buildingIds.length > MAX_BATCH_SIZE) {
    throw new Error("Candidate detail lookup requires 1 to 5000 snapshot identifiers");
  }
  let cursorId: string | null = null;
  while (true) {
    const { rows } = await connection.query(publicationCandidatesSql, [
      cursorId, CANDIDATE_PAGE_SIZE, buildingIds,
    ]);
    if (!rows.length) return;
    for (const row of rows) yield row;
    cursorId = String(rows[rows.length - 1].building_id);
    if (rows.length < CANDIDATE_PAGE_SIZE) return;
  }
}

function rowFingerprint(row: Record<string, unknown>) {
  return sha256({
    buildingId: row.building_id,
    bin: row.bin,
    publishedAt: row.published_at,
    latitude: row.latitude,
    longitude: row.longitude,
    sourceName: row.source_name,
    sourceRecordId: row.source_record_id,
    sourceUpdatedAt: row.source_updated_at,
    retrievedAt: row.retrieved_at,
    binVerifiedAt: row.bin_verified_at,
    binSourceName: row.bin_source_name,
    binSourceRecordId: row.bin_source_record_id,
    evidenceBin: row.evidence_bin,
    expectedAddresses: row.expected_addresses,
    expectedIdentifiers: row.expected_identifiers,
    currentAddresses: row.current_addresses,
    currentIdentifiers: row.current_identifiers,
    identifierDetails: row.identifier_details,
    issues: row.issues,
    evidenceRunId: row.evidence_run_id,
    evidenceRulesVersion: row.evidence_rules_version,
    evidenceSnapshotSha256: row.evidence_snapshot_sha256,
    verifiedAddressCount: row.verified_address_count,
  });
}

function numberValue(value: unknown, label: string) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${label} in publication snapshot`);
  return parsed;
}

function jsonObject(value: unknown): ExclusionSummary {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (error) {
      throw new Error("Invalid exclusion summary returned by publication snapshot", { cause: error });
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid exclusion summary returned by publication snapshot");
  }
  const result: ExclusionSummary = {};
  for (const [reason, count] of Object.entries(value)) result[reason] = numberValue(count, "exclusion count");
  return result;
}

async function writeLine(stream: WriteStream | undefined, line: string) {
  if (!stream) return;
  if (stream.errored) throw stream.errored;
  if (!stream.write(`${line}\n`)) await once(stream, "drain");
}

function canonicalHeader(metadata: Record<string, unknown>) {
  return JSON.stringify(stable({
    formatVersion: 2,
    rulesVersion: RULES_VERSION,
    action: metadata.action,
    targetDatabase: metadata.target_database,
    importRunId: metadata.import_run_id,
    importSnapshotSha256: metadata.import_snapshot_sha256,
    sourceVersion: String(metadata.source_version),
    publicationVersion: String(metadata.publication_version),
    limit: Number(metadata.candidate_limit),
    candidateCount: Number(metadata.candidate_count),
    excludedCount: Number(metadata.excluded_count),
    exclusionReasons: jsonObject(metadata.exclusion_reasons),
    compensatesOperationId: metadata.compensates_operation_id ?? null,
  }));
}

export async function createPlan(
  connection: Queryable,
  action: Action,
  targetDatabase: string,
  limit: number,
  compensateOperationId?: string,
  outputs: PlanOutputPaths = {},
): Promise<Plan> {
  if (!["publish", "unpublish"].includes(action) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE) {
    throw new Error("Invalid publication plan parameters");
  }
  const candidatePath = outputs.candidates ? resolve(outputs.candidates) : undefined;
  const excludedPath = outputs.excluded ? resolve(outputs.excluded) : undefined;
  const planPath = outputs.plan ? resolve(outputs.plan) : undefined;
  const paths = [candidatePath, excludedPath, planPath].filter(Boolean);
  const distinctPaths = new Set(process.platform === "win32" ? paths.map(path => path?.toLowerCase()) : paths);
  if (distinctPaths.size !== paths.length) throw new Error("Plan output paths must be different");

  const createdFiles: string[] = [];
  const streams: Array<{ stream: WriteStream; closed: Promise<unknown> }> = [];
  let transactionOpen = false;
  let commitStarted = false;
  async function openOutput(path: string) {
    const file = await open(path, "wx", 0o600);
    createdFiles.push(path);
    return file;
  }
  async function startStream(path: string | undefined) {
    if (!path) return undefined;
    const file = await openOutput(path);
    const stream = file.createWriteStream({ flush: true });
    streams.push({ stream, closed: finished(stream).then(() => undefined, error => error) });
    return stream;
  }
  try {
    const candidateStream = await startStream(candidatePath);
    const excludedStream = await startStream(excludedPath);
    await connection.query("BEGIN");
    transactionOpen = true;
    await connection.query(importLockSql);
    const { rows: [metadata] } = await connection.query(`
      SELECT * FROM catalog_import.create_publication_plan($1, $2, $3, $4::uuid)
    `, [action, targetDatabase, limit, compensateOperationId ?? null]);
    if (!metadata) throw new Error("Publication plan snapshot was not created");

    const planHasher = createHash("sha256").update(canonicalHeader(metadata));
    const candidatesHasher = createHash("sha256");
    const excludedHasher = createHash("sha256");
    const firstBatchRows: SnapshotRow[] = [];
    let cursor = 0;

    while (true) {
      const { rows } = await connection.query(`
        SELECT * FROM catalog_import.read_publication_plan_rows($1::uuid, $2::bigint, $3::integer)
      `, [metadata.plan_id, String(cursor), MAX_BATCH_SIZE]);
      if (!rows.length) break;
      for (const raw of rows) {
        const row = raw as SnapshotRow;
        const buildingId = String(row.building_id);
        const bin = typeof row.bin === "string" ? row.bin : null;
        const reasons = Array.isArray(row.exclusion_reasons)
          ? row.exclusion_reasons.map(String) : [];
        const eligible = row.eligible === true;
        const expectedPublishedAt = row.expected_published_at === null
          ? null : String(row.expected_published_at);
        const payload = JSON.stringify([
          String(row.ordinal),
          row.candidate_ordinal === null ? null : String(row.candidate_ordinal),
          buildingId,
          bin,
          eligible,
          reasons,
          expectedPublishedAt,
        ]);
        planHasher.update("\n").update(payload);

        if (eligible) {
          const entry = JSON.stringify({ ordinal: String(row.candidate_ordinal), buildingId, bin });
          candidatesHasher.update(entry).update("\n");
          await writeLine(candidateStream, entry);
          if (firstBatchRows.length < limit) firstBatchRows.push(row);
        } else {
          const entry = JSON.stringify({ ordinal: String(row.ordinal), buildingId, bin, reasons });
          excludedHasher.update(entry).update("\n");
          await writeLine(excludedStream, entry);
        }
        cursor = numberValue(row.ordinal, "snapshot ordinal");
      }
    }

    for (const { stream } of streams) stream.end();
    for (const { closed } of streams) {
      const error = await closed;
      if (error) throw error;
    }

    const candidateIds = firstBatchRows.map(row => String(row.building_id));
    const currentById = new Map<string, Record<string, unknown>>();
    if (candidateIds.length) {
      for await (const row of candidateRows(connection, candidateIds)) {
        currentById.set(String(row.building_id), row);
      }
    }
    const candidates = firstBatchRows.map((snapshotRow): Candidate => {
      const buildingId = String(snapshotRow.building_id);
      const current = currentById.get(buildingId);
      if (!current ||
          (!compensateOperationId && (current.bin === null ? null : String(current.bin)) !==
            (snapshotRow.bin === null ? null : String(snapshotRow.bin))) ||
          (current.published_at === null ? null : String(current.published_at)) !==
            (snapshotRow.expected_published_at === null ? null : String(snapshotRow.expected_published_at))) {
        throw new Error("Catalog changed while creating the publication plan; retry the dry-run");
      }
      return {
        buildingId,
        bin: snapshotRow.bin === null ? null : String(snapshotRow.bin),
        expectedPublishedAt: snapshotRow.expected_published_at === null
          ? null : String(snapshotRow.expected_published_at),
        stateSha256: rowFingerprint(current),
      };
    });

    const digest = planHasher.digest("hex");
    const candidateListSha256 = candidatesHasher.digest("hex");
    const excludedListSha256 = excludedHasher.digest("hex");
    await connection.query(`
      SELECT catalog_import.seal_publication_plan($1::uuid, $2, $3, $4)
    `, [metadata.plan_id, digest, candidateListSha256, excludedListSha256]);
    const candidateCount = numberValue(metadata.candidate_count, "candidate count");
    const excludedCount = numberValue(metadata.excluded_count, "excluded count");
    const exclusionReasons = jsonObject(metadata.exclusion_reasons);
    const plan: Plan = {
      formatVersion: 2,
      rulesVersion: RULES_VERSION,
      planId: String(metadata.plan_id),
      action,
      targetDatabase,
      importRunId: String(metadata.import_run_id),
      importSnapshotSha256: String(metadata.import_snapshot_sha256),
      sourceVersion: String(metadata.source_version),
      publicationVersion: String(metadata.publication_version),
      generatedAt: new Date(String(metadata.created_at)).toISOString(),
      expiresAt: new Date(String(metadata.expires_at)).toISOString(),
      limit,
      candidates,
      candidateCount,
      excludedCount,
      exclusionReasons,
      ...(candidatePath ? { candidateListPath: candidatePath } : {}),
      ...(excludedPath ? { excludedListPath: excludedPath } : {}),
      candidateListSha256,
      excludedListSha256,
      deferred: Math.max(0, candidateCount - candidates.length),
      count: candidates.length,
      ...(compensateOperationId ? { compensatesOperationId: compensateOperationId } : {}),
      sha256: digest,
    };
    if (planPath) {
      const file = await openOutput(planPath);
      try {
        await file.writeFile(JSON.stringify(plan, null, 2) + "\n");
        await file.sync();
      } finally {
        await file.close();
      }
    }
    // The complete files can now identify the snapshot even if COMMIT loses its response.
    commitStarted = true;
    await connection.query("COMMIT");
    return plan;
  } catch (error) {
    for (const { stream } of streams) stream.destroy();
    await Promise.all(streams.map(({ closed }) => closed));
    if (transactionOpen) await connection.query("ROLLBACK").catch(() => undefined);
    if (commitStarted && planPath) {
      throw new Error(`Publication plan commit could not be confirmed. Check --status "${planPath}".`, { cause: error });
    }
    if (!commitStarted) await Promise.allSettled(createdFiles.map(path => rm(path, { force: true })));
    throw error;
  }
}

function validatePlan(plan: Plan) {
  if (!plan || plan.formatVersion !== 2 || plan.rulesVersion !== RULES_VERSION ||
      !uuidPattern.test(plan.planId) || !["publish", "unpublish"].includes(plan.action) ||
      typeof plan.targetDatabase !== "string" || !plan.targetDatabase ||
      !uuidPattern.test(plan.importRunId) ||
      !/^[0-9a-f]{64}$/.test(plan.importSnapshotSha256) ||
      !/^[0-9]+$/.test(plan.sourceVersion) || !/^[0-9]+$/.test(plan.publicationVersion) ||
      !Number.isSafeInteger(plan.limit) || plan.limit < 1 || plan.limit > MAX_BATCH_SIZE ||
      !Array.isArray(plan.candidates) || plan.count !== plan.candidates.length ||
      plan.count < 0 || plan.count > plan.limit ||
      !Number.isSafeInteger(plan.candidateCount) || plan.candidateCount < plan.count ||
      !Number.isSafeInteger(plan.excludedCount) || plan.excludedCount < 0 ||
      !Number.isSafeInteger(plan.deferred) || plan.deferred !== plan.candidateCount - plan.count ||
      !Number.isFinite(Date.parse(plan.generatedAt)) || !Number.isFinite(Date.parse(plan.expiresAt)) ||
      !/^[0-9a-f]{64}$/.test(plan.candidateListSha256) ||
      !/^[0-9a-f]{64}$/.test(plan.excludedListSha256) ||
      !/^[0-9a-f]{64}$/.test(plan.sha256) ||
      (plan.compensatesOperationId !== undefined && !uuidPattern.test(plan.compensatesOperationId))) {
    throw new Error("Invalid catalog publication plan");
  }
  const buildingIds = new Set<string>();
  const bins = new Set<string>();
  for (const candidate of plan.candidates) {
    if (!uuidPattern.test(candidate.buildingId) ||
        (candidate.bin !== null && (typeof candidate.bin !== "string" ||
          !/^[1-5][0-7][0-9]{5}$/.test(candidate.bin) || candidate.bin.slice(1) === "000000")) ||
        (plan.action === "publish" && candidate.bin === null) ||
        !/^[0-9a-f]{64}$/.test(candidate.stateSha256) ||
        (candidate.expectedPublishedAt !== null &&
          (typeof candidate.expectedPublishedAt !== "string" ||
            !Number.isFinite(Date.parse(candidate.expectedPublishedAt)))) ||
        buildingIds.has(candidate.buildingId) ||
        (candidate.bin !== null && bins.has(candidate.bin))) {
      throw new Error("Invalid catalog publication candidate");
    }
    buildingIds.add(candidate.buildingId);
    if (candidate.bin !== null) bins.add(candidate.bin);
  }
}

function assertPlanMatchesDatabase(plan: Plan, row: Record<string, unknown>) {
  if (String(row.plan_id) !== plan.planId || row.actor === null ||
      String(row.action) !== plan.action ||
      String(row.target_database) !== plan.targetDatabase ||
      Number(row.rules_version) !== plan.rulesVersion ||
      String(row.import_run_id) !== plan.importRunId ||
      String(row.import_snapshot_sha256) !== plan.importSnapshotSha256 ||
      String(row.source_version) !== plan.sourceVersion ||
      String(row.publication_version) !== plan.publicationVersion ||
      Number(row.candidate_limit) !== plan.limit ||
      Number(row.candidate_count) !== plan.candidateCount ||
      Number(row.excluded_count) !== plan.excludedCount ||
      String(row.checksum) !== plan.sha256 ||
      String(row.candidate_list_sha256) !== plan.candidateListSha256 ||
      String(row.excluded_list_sha256) !== plan.excludedListSha256 ||
      String(row.compensates_operation_id ?? "") !== String(plan.compensatesOperationId ?? "")) {
    throw new Error("Plan file does not match the sealed database snapshot");
  }
}

export async function applyPlan(
  connection: pg.Client,
  plan: Plan,
  confirmation: { targetDatabase: string; count: number; sha256: string },
  operationId = randomUUID(),
  batch = 0,
) {
  validatePlan(plan);
  if (confirmation.targetDatabase !== plan.targetDatabase ||
      confirmation.sha256 !== plan.sha256 ||
      !Number.isSafeInteger(batch) || batch < 0) {
    throw new Error("Explicit confirmation does not match the dry-run plan");
  }

  let stale = false;
  let failure: { error: unknown } | undefined;
  let commitStarted = false;
  await connection.query("BEGIN");
  try {
    await connection.query(importLockSql);
    const { rows: [identity] } = await connection.query(
      "SELECT current_database() AS database, session_user AS actor",
    );
    if (identity.database !== plan.targetDatabase) throw new Error("Connected database does not match the plan");
    const { rows: [storedPlan] } = await connection.query(
      "SELECT * FROM catalog_import.read_publication_plan($1::uuid)",
      [plan.planId],
    );
    if (!storedPlan) throw new Error("Publication snapshot is unavailable");
    assertPlanMatchesDatabase(plan, storedPlan);
    const calculatedCount = Math.min(
      plan.limit,
      plan.candidateCount - batch * plan.limit,
    );
    if (calculatedCount < 1 || confirmation.count !== calculatedCount) {
      throw new Error("Explicit confirmation count does not match this publication batch");
    }
    const { rows: [receipt] } = await connection.query(`
      SELECT catalog_import.read_publication_batch_receipt($1, $2, $3, $4, $5) AS operation_id
    `, [plan.planId, batch, confirmation.targetDatabase, confirmation.count, confirmation.sha256]);
    if (receipt.operation_id) {
      await connection.query("COMMIT");
      return String(receipt.operation_id);
    }
    if (Number(storedPlan.next_batch) !== batch ||
        !["ready", "applying"].includes(String(storedPlan.status))) {
      throw new Error("Publication batch is stale, already applied, or out of sequence");
    }
    const { rows: batchRows } = await connection.query(`
      SELECT * FROM catalog_import.read_publication_plan_batch($1::uuid, $2::integer)
    `, [plan.planId, batch]);
    if (batchRows.length !== calculatedCount) throw new Error("Publication batch snapshot is incomplete");

    // Keep the transaction's advisory lock while rolling back a failed write and recording its audit.
    await connection.query("SAVEPOINT publication_batch");
    try {
      const candidateIds = batchRows.map(row => String(row.building_id));
      const stateFingerprints = [];
      for await (const row of candidateRows(connection, candidateIds)) {
        stateFingerprints.push({ building_id: String(row.building_id), state_sha256: rowFingerprint(row) });
      }
      const { rows: [result] } = await connection.query(`
        SELECT catalog_import.apply_publication_plan_batch(
          $1::uuid, $2::integer, $3::uuid, $4::text, $5::integer, $6::text, $7::jsonb
        ) AS updated_count
      `, [
        plan.planId, batch, operationId, confirmation.targetDatabase, confirmation.count,
        confirmation.sha256, JSON.stringify(stateFingerprints),
      ]);
      stale = Number(result.updated_count) === -1;
      if (!stale && Number(result.updated_count) !== calculatedCount) {
        throw new Error("Publication batch did not apply completely");
      }
    } catch (error) {
      failure = { error };
      try {
        await connection.query("ROLLBACK TO SAVEPOINT publication_batch");
        await connection.query(`
          SELECT catalog_import.record_publication_plan_failure($1, $2, $3, $4, $5, $6)
        `, [plan.planId, operationId, batch, calculatedCount, plan.sha256,
          error instanceof Error ? error.message : "unknown failure",
        ]);
      } catch (auditError) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message} (publication failure audit could not be saved)`, { cause: auditError });
      }
    }
    if (stale) {
      await connection.query(
        "SELECT catalog_import.record_publication_plan_failure($1, $2, $3, $4, $5, $6)",
        [plan.planId, operationId, batch, calculatedCount, plan.sha256, "Publication plan is stale"],
      );
    }
    commitStarted = true;
    await connection.query("COMMIT");
  } catch (error) {
    await connection.query("ROLLBACK").catch(() => undefined);
    if (commitStarted) {
      throw new Error("Publication batch commit could not be confirmed. Retry the same confirmed batch.", { cause: error });
    }
    throw error;
  }
  if (stale) throw new Error("Publication plan is stale; generate a new dry-run");
  if (failure) throw failure.error;
  return operationId;
}

async function readPlanFile(path: string) {
  return JSON.parse(await readFile(resolve(path), "utf8")) as Plan;
}

export async function runCli() {
  const { values } = parseArgs({ options: {
    action: { type: "string" },
    limit: { type: "string" },
    out: { type: "string" },
    apply: { type: "string" },
    status: { type: "string" },
    "clean-expired": { type: "boolean" },
    batch: { type: "string" },
    "confirm-target": { type: "string" },
    "confirm-count": { type: "string" },
    "confirm-sha256": { type: "string" },
    compensate: { type: "string" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("catalog-publication --action publish|unpublish [--limit N] [--out plan.json]");
    console.log("catalog-publication --apply plan.json --batch N --confirm-target DB --confirm-count N --confirm-sha256 SHA256");
    console.log("catalog-publication --compensate OPERATION_ID [--out plan.json]");
    console.log("catalog-publication --status plan.json | --clean-expired");
    return;
  }
  if ([values.action, values.apply, values.compensate, values.status, values["clean-expired"]].filter(Boolean).length !== 1) {
    throw new Error("Choose exactly one publication action");
  }
  const connectionString = process.env.RENTTRUTH_PUBLICATION_DATABASE_URL;
  if (!connectionString) throw new Error("Set RENTTRUTH_PUBLICATION_DATABASE_URL");
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.search || url.hash ||
      !["127.0.0.1", "::1"].includes(url.hostname.replace(/^\[|\]$/g, ""))) {
    throw new Error("Publication CLI requires a numeric loopback PostgreSQL URL without connection overrides");
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!database || !url.username) throw new Error("Publication database and operator login are required");
  if (database === "renttruth_full_catalog") {
    throw new Error("The protected renttruth_full_catalog database is never a publication target");
  }
  const client = new pg.Client({ connectionString, ssl: false, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const { rows: [server] } = await client.query("SHOW server_version_num");
    if (!isSupportedPostgresVersion(server.server_version_num)) {
      throw new Error("Publication CLI requires stable PostgreSQL 18.6 or a later 18.x release");
    }
    await client.query("SET ROLE renttruth_catalog_publisher");
    const { rows: [identity] } = await client.query(
      "SELECT current_database() AS database, session_user AS actor",
    );
    if (identity.database === "renttruth_full_catalog") {
      throw new Error("The protected renttruth_full_catalog database is never a publication target");
    }
    if (values.status) {
      const plan = await readPlanFile(values.status);
      validatePlan(plan);
      const { rows: [stored] } = await client.query(
        "SELECT * FROM catalog_import.read_publication_plan($1::uuid)", [plan.planId],
      );
      assertPlanMatchesDatabase(plan, stored);
      console.log(JSON.stringify({ planId: plan.planId, status: stored.status, nextBatch: Number(stored.next_batch) }));
      return;
    }
    if (values["clean-expired"]) {
      const { rows } = await client.query("SELECT * FROM catalog_import.clean_expired_publication_snapshot()");
      console.log(JSON.stringify(rows[0] ?? { complete: true, removed_rows: "0" }));
      return;
    }
    if (values.apply) {
      const plan = await readPlanFile(values.apply);
      const count = Number(values["confirm-count"]);
      const batch = Number(values.batch);
      if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(batch) || batch < 0 ||
          !values["confirm-target"] || !values["confirm-sha256"]) {
        throw new Error("Apply requires --batch, --confirm-target, --confirm-count and --confirm-sha256");
      }
      const operationId = await applyPlan(client, plan, {
        targetDatabase: values["confirm-target"],
        count,
        sha256: values["confirm-sha256"],
      }, randomUUID(), batch);
      const { rows: [updatedPlan] } = await client.query(
        "SELECT * FROM catalog_import.read_publication_plan($1::uuid)",
        [plan.planId],
      );
      console.log(JSON.stringify({
        status: updatedPlan.status,
        operationId,
        planId: plan.planId,
        appliedBatch: batch,
        count,
        nextBatch: Number(updatedPlan.next_batch),
      }, null, 2));
      return;
    }
    const action = values.compensate ? "unpublish" : values.action;
    if (action !== "publish" && action !== "unpublish") throw new Error("Choose --action publish or unpublish");
    const limit = values.limit === undefined ? DEFAULT_BATCH_SIZE : Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE) {
      throw new Error(`--limit must be between 1 and ${MAX_BATCH_SIZE}`);
    }
    const output = resolve(values.out ?? `.catalog-publication-${randomUUID()}.json`);
    const plan = await createPlan(
      client,
      action,
      String(identity.database),
      limit,
      values.compensate,
      { plan: output, candidates: `${output}.candidates.ndjson`, excluded: `${output}.excluded.ndjson` },
    );
    console.log(JSON.stringify({
      mode: "dry-run",
      action: plan.action,
      targetDatabase: plan.targetDatabase,
      count: plan.count,
      candidates: plan.candidateCount,
      deferred: plan.deferred,
      excluded: plan.excludedCount,
      exclusionReasons: plan.exclusionReasons,
      rulesVersion: plan.rulesVersion,
      sha256: plan.sha256,
      candidateList: plan.candidateListPath,
      candidateListSha256: plan.candidateListSha256,
      excludedList: plan.excludedListPath,
      excludedListSha256: plan.excludedListSha256,
      plan: output,
    }, null, 2));
  } finally {
    await client.end();
  }
}
