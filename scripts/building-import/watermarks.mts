import type { SourceStamp } from "./input.mts";

export type SnapshotSet = { building: SourceStamp; points: SourceStamp; pad: SourceStamp };
const sources = ["building", "points", "pad"] as const;
export type SourceCounts = Record<keyof SnapshotSet, number>;
type AppliedStamp = SourceStamp & { recordCount: string };
export const importLockSql = "SELECT pg_advisory_xact_lock(20361203, 1)";

type Connection = {
  query(sql: string, parameters?: string[]): Promise<{ rows: unknown[] }>;
};

function assertFreshSnapshots(snapshots: SnapshotSet, counts: SourceCounts, previous: AppliedStamp[], hasCatalog: boolean) {
  if (!previous.length) {
    if (hasCatalog) throw new Error("Existing catalog has no source watermark. Establish an audited baseline before importing.");
    return;
  }
  const known = new Map(previous.map(stamp => [stamp.datasetId, stamp]));
  if (known.size !== sources.length) throw new Error("Incomplete catalog source watermarks");
  for (const source of sources) {
    const snapshot = snapshots[source];
    const old = known.get(snapshot.datasetId);
    if (!old) throw new Error(`Missing catalog source watermark: ${source}`);
    if (snapshot.releasedAt < old.releasedAt || (source === "pad" && snapshot.revision < old.revision)) {
      throw new Error(`Stale ${source} snapshot: ${snapshot.revision}, catalog uses ${old.revision}`);
    }
    if (snapshot.revision === old.revision && snapshot.sha256 !== old.sha256) {
      throw new Error(`Conflicting SHA-256 for an already applied ${source} revision: ${snapshot.revision}`);
    }
    if (snapshot.revision === old.revision && String(counts[source]) !== old.recordCount) {
      throw new Error(`Conflicting record count for an already applied ${source} revision: ${snapshot.revision}`);
    }
  }
}

// Run after taking the catalog transaction lock and before writing any catalog rows.
export async function guardSnapshots(connection: Connection, snapshots: SnapshotSet, counts: SourceCounts) {
  const { rows: [table] } = await connection.query(
    "SELECT to_regclass('catalog_import.source_watermarks') IS NOT NULL AS available",
  );
  if (!(table as { available: boolean }).available) {
    throw new Error("Catalog writes require the approved source-watermark migration");
  }
  // Fail instead of mistaking a catalog hidden by RLS for an empty catalog.
  await connection.query("SET LOCAL row_security = off");
  const { rows: previous } = await connection.query(`
    SELECT dataset_id AS "datasetId", revision, sha256, record_count::text AS "recordCount",
      to_char(released_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "releasedAt"
    FROM catalog_import.source_watermarks FOR UPDATE
  `);
  let hasCatalog = false;
  if (!previous.length) {
    const { rows: [catalog] } = await connection.query("SELECT EXISTS(SELECT 1 FROM public.buildings) AS populated");
    hasCatalog = (catalog as { populated: boolean }).populated;
  }
  assertFreshSnapshots(snapshots, counts, previous as AppliedStamp[], hasCatalog);
}

export async function saveWatermarks(connection: Connection, snapshots: SnapshotSet, counts: SourceCounts) {
  for (const source of sources) {
    const stamp = snapshots[source];
    await connection.query(`
      INSERT INTO catalog_import.source_watermarks AS current (dataset_id, revision, released_at, sha256, record_count)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (dataset_id) DO UPDATE SET revision = excluded.revision,
        released_at = excluded.released_at, sha256 = excluded.sha256,
        record_count = excluded.record_count, applied_at = excluded.applied_at
      WHERE (current.revision, current.released_at, current.sha256, current.record_count)
        IS DISTINCT FROM (excluded.revision, excluded.released_at, excluded.sha256, excluded.record_count)
    `, [stamp.datasetId, stamp.revision, stamp.releasedAt, stamp.sha256, String(counts[source])]);
  }
}
