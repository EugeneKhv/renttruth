import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import { from as copyFrom } from "pg-copy-streams";
import type { Candidate } from "./staging.mts";
import { guardSnapshots, importLockSql, saveWatermarks, type SnapshotSet, type SourceCounts } from "./watermarks.mts";
import { checkRunCompleteness, guardRunScope, recordRun, type ImportPlan } from "./import-runs.mts";

export const setupSql = `
  CREATE TEMP TABLE import_candidates (data jsonb NOT NULL) ON COMMIT DROP;
  CREATE TEMP TABLE import_changed (building_id uuid PRIMARY KEY) ON COMMIT DROP;
`;

export const prepareSql = `
  CREATE TEMP TABLE import_buildings ON COMMIT DROP AS
    SELECT d->>'bin' bin, d->>'doitt' doitt, d->>'base' base, d->>'map' map,
      (d->>'edited')::timestamptz edited, (d->>'retrievedAt')::timestamptz retrieved,
      (d#>>'{point,lon}')::double precision lon, (d#>>'{point,lat}')::double precision lat,
      (d#>>'{point,edited}')::timestamptz point_edited,
      (d->>'pointRetrievedAt')::timestamptz point_retrieved,
      (d->>'padRetrievedAt')::timestamptz pad_retrieved,
      d->'addresses' addresses,
      d->'qualityIssues' quality_issues,
      coalesce(i.building_id, gen_random_uuid()) building_id, i.building_id IS NULL is_new
    FROM (SELECT data d FROM import_candidates) AS candidates
    LEFT JOIN public.building_identifiers i ON i.identifier_type = 'bin' AND i.identifier_value = d->>'bin';
`;

const applyStatements = {
  insertedBuildings: `
    INSERT INTO public.buildings
      (id, latitude, longitude, source_name, source_record_id, source_updated_at, retrieved_at)
    SELECT building_id, lat, lon,
      CASE WHEN lat IS NULL THEN 'NYC BUILDING (5zhs-2jue)' ELSE 'NYC BUILDING_P (u9wf-3gbt)' END,
      doitt, CASE WHEN lat IS NULL THEN edited ELSE point_edited END,
      CASE WHEN lat IS NULL THEN retrieved ELSE point_retrieved END
    FROM import_buildings WHERE is_new
    RETURNING id AS building_id
  `,
  updatedLocations: `
    UPDATE public.buildings b SET latitude = s.lat, longitude = s.lon,
      source_name = 'NYC BUILDING_P (u9wf-3gbt)', source_record_id = s.doitt,
      source_updated_at = s.point_edited, retrieved_at = s.point_retrieved
    FROM import_buildings s WHERE b.id = s.building_id AND NOT s.is_new AND s.lat IS NOT NULL
      AND (b.latitude, b.longitude, b.source_name, b.source_record_id, b.source_updated_at)
        IS DISTINCT FROM (s.lat, s.lon, 'NYC BUILDING_P (u9wf-3gbt)', s.doitt, s.point_edited)
    RETURNING b.id AS building_id
  `,
  changedIdentifiers: `
    INSERT INTO public.building_identifiers AS current
      (building_id, identifier_type, identifier_value, source_name, source_record_id,
       source_updated_at, retrieved_at, verified_at)
    SELECT s.building_id, i.kind, i.value, 'NYC BUILDING (5zhs-2jue)', s.doitt,
      s.edited, s.retrieved, CASE WHEN i.kind = 'bin' THEN transaction_timestamp() END
    FROM import_buildings s
    CROSS JOIN LATERAL (VALUES ('bin', s.bin), ('base_bbl', s.base), ('mappluto_bbl', s.map)) i(kind, value)
    WHERE i.value IS NOT NULL
    ON CONFLICT (building_id, identifier_type) DO UPDATE SET
      identifier_value = excluded.identifier_value, source_name = excluded.source_name,
      source_record_id = excluded.source_record_id, source_updated_at = excluded.source_updated_at,
      retrieved_at = excluded.retrieved_at
    WHERE (current.identifier_value, current.source_name, current.source_record_id, current.source_updated_at)
      IS DISTINCT FROM (excluded.identifier_value, excluded.source_name, excluded.source_record_id, excluded.source_updated_at)
    RETURNING building_id
  `,
  changedAddresses: `
    WITH incoming AS (
      SELECT s.building_id, s.pad_retrieved, a.*
      FROM import_buildings s
      CROSS JOIN LATERAL jsonb_to_recordset(s.addresses)
        a(borough smallint, house text, street text, zip text, ordinary boolean)
    )
    INSERT INTO public.building_addresses AS current
      (building_id, borough_code, house_number, street_name, postal_code, is_primary, source_name, retrieved_at)
    SELECT a.building_id, a.borough, a.house, a.street, a.zip, false, 'NYC PAD (bc8t-ecyu)', a.pad_retrieved
    FROM incoming a
    ON CONFLICT (building_id, borough_code,
      lower(regexp_replace(btrim(house_number), '[[:space:]]+', ' ', 'g')),
      lower(regexp_replace(btrim(street_name), '[[:space:]]+', ' ', 'g')))
    DO UPDATE SET postal_code = excluded.postal_code, retrieved_at = excluded.retrieved_at
    WHERE current.source_name = excluded.source_name AND excluded.postal_code IS NOT NULL
      AND current.postal_code IS DISTINCT FROM excluded.postal_code
    RETURNING building_id
  `,
  assignedPrimaryAddresses: `
    WITH ordinary AS (
      SELECT s.building_id, a.*, count(*) OVER (PARTITION BY s.building_id) ordinary_count
      FROM import_buildings s CROSS JOIN LATERAL jsonb_to_recordset(s.addresses)
        a(borough smallint, house text, street text, ordinary boolean)
      WHERE a.ordinary
    )
    UPDATE public.building_addresses a SET is_primary = true
    FROM ordinary o
    WHERE o.ordinary_count = 1 AND a.building_id = o.building_id AND a.borough_code = o.borough
      AND lower(regexp_replace(btrim(a.house_number), '[[:space:]]+', ' ', 'g')) = lower(o.house)
      AND lower(regexp_replace(btrim(a.street_name), '[[:space:]]+', ' ', 'g')) = lower(o.street)
      AND NOT EXISTS (
        SELECT 1 FROM public.building_addresses p WHERE p.building_id = o.building_id AND p.is_primary
      )
    RETURNING a.building_id
  `,
};

export type Provenance = { retrievedAt: string; pointRetrievedAt: string; padRetrievedAt: string };
type Connection = { query(sql: string, parameters?: (string | number)[]): Promise<{ rows: unknown[] }> };

export async function finishImport(connection: Connection, plan: ImportPlan, snapshots: SnapshotSet, counts: SourceCounts) {
  await connection.query(prepareSql);
  await connection.query("ALTER TABLE import_buildings ADD PRIMARY KEY (bin)");
  await connection.query("CREATE UNIQUE INDEX ON import_buildings (building_id)");
  await checkRunCompleteness(connection, plan);
  const totals: Record<string, number> = {};
  for (const [name, sql] of Object.entries(applyStatements)) {
    const { rows: [row] } = await connection.query(`
      WITH changed AS (${sql}), tracked AS (
        INSERT INTO import_changed (building_id) SELECT building_id FROM changed ON CONFLICT DO NOTHING
      )
      SELECT count(*)::int AS count FROM changed
    `);
    totals[name] = (row as { count: number }).count;
  }
  await saveWatermarks(connection, snapshots, counts);
  const run = await recordRun(connection, plan, snapshots);
  await connection.query(`
    INSERT INTO catalog_import.building_publication_evidence AS current
      (building_id, bin, import_run_id, rules_version, snapshot_sha256,
       expected_addresses, expected_identifiers, issues, verified_address_count)
    SELECT s.building_id, s.bin, $1, $2, $3,
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'boroughCode', a.borough,
          'houseNumber', a.house,
          'streetName', a.street,
          'postalCode', a.zip,
          'sourceName', 'NYC PAD (bc8t-ecyu)',
          'sourceRecordId', null,
          'sourceUpdatedAt', null
        ) ORDER BY a.borough, lower(a.house), lower(a.street), a.zip NULLS LAST)
        FROM jsonb_to_recordset(s.addresses)
          a(borough smallint, house text, street text, zip text, ordinary boolean, bblVerified boolean)
      ), '[]'::jsonb),
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'identifierType', identifier.kind,
          'identifierValue', identifier.value,
          'sourceName', 'NYC BUILDING (5zhs-2jue)',
          'sourceRecordId', s.doitt,
          'sourceUpdatedAt', s.edited
        ) ORDER BY identifier.kind)
        FROM (VALUES ('bin', s.bin), ('base_bbl', s.base), ('mappluto_bbl', s.map))
          identifier(kind, value)
        WHERE identifier.value IS NOT NULL
      ), '[]'::jsonb),
      coalesce(s.quality_issues, '[]'::jsonb),
      (SELECT count(*)::int FROM jsonb_to_recordset(s.addresses)
        a("bblVerified" boolean) WHERE a."bblVerified")
    FROM import_buildings s
    ON CONFLICT (building_id) DO UPDATE SET
      bin = excluded.bin,
      import_run_id = excluded.import_run_id,
      rules_version = excluded.rules_version,
      snapshot_sha256 = excluded.snapshot_sha256,
      expected_addresses = excluded.expected_addresses,
      expected_identifiers = excluded.expected_identifiers,
      issues = excluded.issues,
      verified_address_count = excluded.verified_address_count,
      recorded_at = statement_timestamp()
  `, [run.id, run.rules_version, run.snapshot_sha256]);
  return { totals, run };
}

export async function applyLocal(
  candidates: AsyncIterable<Candidate>, provenance: Provenance, snapshots: SnapshotSet, counts: SourceCounts, plan: ImportPlan,
) {
  const database = process.env.BUILDING_IMPORT_PG_DATABASE;
  const user = process.env.BUILDING_IMPORT_PG_USER;
  const port = Number(process.env.BUILDING_IMPORT_PG_PORT ?? 5432);
  if (!database || !user || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Set BUILDING_IMPORT_PG_DATABASE, BUILDING_IMPORT_PG_USER and optionally BUILDING_IMPORT_PG_PORT");
  }
  const client = new pg.Client({
    host: "127.0.0.1", database, user, port, ssl: false,
    password: process.env.BUILDING_IMPORT_PG_PASSWORD, connectionTimeoutMillis: 5000,
  });
  let transactionStarted = false;
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    transactionStarted = true;
    await client.query(importLockSql);
    await guardSnapshots(client, snapshots, counts);
    await guardRunScope(client, plan.scope);
    await client.query(setupSql);
    const copy = client.query(copyFrom("COPY import_candidates(data) FROM STDIN WITH (FORMAT csv)"));
    await pipeline(Readable.from((async function* () {
      for await (const candidate of candidates) {
        yield '"' + JSON.stringify({ ...candidate, ...provenance }).replace(/"/g, '""') + '"\n';
      }
    })()), copy);
    const result = await finishImport(client, plan, snapshots, counts);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    if (transactionStarted) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}
