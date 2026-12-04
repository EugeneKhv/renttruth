import { createHash } from "node:crypto";
import type { SnapshotSet } from "./watermarks.mts";

export type ImportPlan = { scope: "pilot" | "full"; eligibleBins: number; rulesVersion: number };
type Connection = { query(sql: string, parameters?: (string | number)[]): Promise<{ rows: unknown[] }> };

export function snapshotFingerprint(snapshots: SnapshotSet) {
  const sources = [snapshots.building, snapshots.points, snapshots.pad];
  return createHash("sha256").update(JSON.stringify(sources.map(({ datasetId, sha256 }) =>
    [datasetId, sha256]))).digest("hex");
}

// Called with the same transaction lock as the watermark check.
export async function guardRunScope(connection: Connection, scope: ImportPlan["scope"]) {
  const { rows: [row] } = await connection.query(`
    SELECT EXISTS(SELECT 1 FROM catalog_import.import_runs) AS has_runs,
      EXISTS(SELECT 1 FROM catalog_import.import_runs WHERE scope <> $1) AS other_scope,
      (EXISTS(SELECT 1 FROM public.buildings)
        OR EXISTS(SELECT 1 FROM catalog_import.source_watermarks)) AS has_state
  `, [scope]);
  const state = row as { has_runs: boolean; other_scope: boolean; has_state: boolean };
  if (state.other_scope) throw new Error("Pilot and full imports require separate databases");
  if (!state.has_runs && state.has_state) {
    throw new Error("Existing catalog has no import scope. Use a fresh database or establish an audited scope baseline.");
  }
}

export async function checkRunCompleteness(connection: Connection, plan: ImportPlan) {
  const { rows: [row] } = await connection.query("SELECT count(*)::int AS bins FROM import_buildings");
  const processed = (row as { bins: number }).bins;
  const required = plan.scope === "full" ? plan.eligibleBins : 100;
  if (processed !== required || processed > plan.eligibleBins || processed === 0) {
    throw new Error(`Incomplete ${plan.scope} import: expected ${required} eligible candidates, staged ${processed}`);
  }
}

export type ImportRun = {
  id: string; scope: ImportPlan["scope"]; snapshot_sha256: string; rules_version: number;
  eligible_bins: number; processed_bins: number; inserted_buildings: number;
  updated_buildings: number; unchanged_buildings: number; started_at: Date; committed_at: Date;
};

export async function recordRun(connection: Connection, plan: ImportPlan, snapshots: SnapshotSet) {
  const { rows: [run] } = await connection.query(`
    INSERT INTO catalog_import.import_runs
      (scope, snapshot_sha256, rules_version, eligible_bins, processed_bins,
       inserted_buildings, updated_buildings, unchanged_buildings)
    SELECT $1, $2, $3, $4, count(*),
      count(*) FILTER (WHERE b.is_new),
      count(*) FILTER (WHERE NOT b.is_new AND c.building_id IS NOT NULL),
      count(*) FILTER (WHERE NOT b.is_new AND c.building_id IS NULL)
    FROM import_buildings b LEFT JOIN import_changed c USING (building_id)
    RETURNING id, scope, snapshot_sha256, rules_version, eligible_bins::int, processed_bins::int,
      inserted_buildings::int, updated_buildings::int, unchanged_buildings::int, started_at, committed_at
  `, [plan.scope, snapshotFingerprint(snapshots), plan.rulesVersion, plan.eligibleBins]);
  return run as ImportRun;
}
