import { bblId, binId, normalizeAddress, type BuildingMatch } from "../nyc-search.ts";
import { safePostgresErrorCode } from "./postgres-error-code.ts";

const MAX_RESULTS = 20;
const RESULT_WINDOW = MAX_RESULTS + 1;
const BOROUGHS = new Map([
  ["manhattan", 1],
  ["bronx", 2],
  ["brooklyn", 3],
  ["queens", 4],
  ["staten island", 5],
]);
type ValidatedQuery =
  | { kind: "bin"; bin: string }
  | { kind: "bbl"; bbl: string }
  | { kind: "address"; houseNumber: string; streetName: string; borough: number | null; zip: string | null };
type SearchRow = { building_id: string; bin: string; address: string | null };
type SearchExecutor = (
  sql: string,
  parameters: Array<string | number | null>,
) => Promise<{ rows: SearchRow[] }>;

export type CatalogSearchResult =
  | { kind: "matches"; matches: BuildingMatch[] }
  | { kind: "ambiguous"; matches: BuildingMatch[]; incomplete?: true }
  | { kind: "empty"; matches: [] }
  | { kind: "invalid"; matches: [] }
  | { kind: "unavailable"; matches: [] };

const normalized = (column: string) =>
  `lower(regexp_replace(btrim(${column}), '[[:space:]]+', ' ', 'g'))`;

const displayAddress = (address: string) => `case when ${address}.building_id is null then null else concat_ws(', ',
  nullif(concat_ws(' ', nullif(btrim(${address}.house_number), ''), nullif(btrim(${address}.street_name), '')), ''),
  case ${address}.borough_code
    when 1 then 'Manhattan'
    when 2 then 'Bronx'
    when 3 then 'Brooklyn'
    when 4 then 'Queens'
    when 5 then 'Staten Island'
  end,
  case when ${address}.postal_code is null then 'NY' else 'NY ' || ${address}.postal_code end
) end`;

const BIN_SEARCH_SQL = `
  SELECT building.id AS building_id, identifier.identifier_value AS bin,
    ${displayAddress("address")} AS address
  FROM public.buildings AS building
  JOIN public.building_identifiers AS identifier
    ON identifier.building_id = building.id
   AND identifier.identifier_type = 'bin'
   AND identifier.verified_at IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT candidate.*
    FROM public.building_addresses AS candidate
    WHERE candidate.building_id = building.id
    ORDER BY candidate.is_primary DESC, candidate.borough_code,
      ${normalized("candidate.house_number")}, ${normalized("candidate.street_name")},
      candidate.postal_code NULLS LAST, candidate.id
    LIMIT 1
  ) AS address ON true
  WHERE building.published_at IS NOT NULL
    AND building.published_at <= statement_timestamp()
    AND identifier.identifier_value = $1
  ORDER BY identifier.identifier_value, building.id
  LIMIT ${RESULT_WINDOW}
`;

const BBL_SEARCH_SQL = `
  SELECT building.id AS building_id, identifier.identifier_value AS bin,
    ${displayAddress("address")} AS address
  FROM public.buildings AS building
  JOIN public.building_identifiers AS identifier
    ON identifier.building_id = building.id
   AND identifier.identifier_type = 'bin'
   AND identifier.verified_at IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT candidate.*
    FROM public.building_addresses AS candidate
    WHERE candidate.building_id = building.id
    ORDER BY candidate.is_primary DESC, candidate.borough_code,
      ${normalized("candidate.house_number")}, ${normalized("candidate.street_name")},
      candidate.postal_code NULLS LAST, candidate.id
    LIMIT 1
  ) AS address ON true
  WHERE building.published_at IS NOT NULL
    AND building.published_at <= statement_timestamp()
    AND EXISTS (
      SELECT 1
      FROM public.building_identifiers AS bbl
      WHERE bbl.building_id = building.id
        AND bbl.identifier_type IN ('base_bbl', 'mappluto_bbl')
        AND bbl.identifier_value = $1
    )
  ORDER BY identifier.identifier_value, building.id
  LIMIT ${RESULT_WINDOW}
`;

const ADDRESS_SEARCH_SQL = `
  WITH candidates AS (
    SELECT DISTINCT ON (address.building_id)
      address.building_id, address.borough_code, address.house_number,
      address.street_name, address.postal_code
    FROM public.building_addresses AS address
    WHERE ${normalized("address.house_number")} = $1
      AND ${normalized("address.street_name")} = $2
      AND ($3::smallint IS NULL OR address.borough_code = $3)
      AND ($4::text IS NULL OR address.postal_code = $4)
      AND EXISTS (
        SELECT 1
        FROM public.buildings AS published
        WHERE published.id = address.building_id
          AND published.published_at IS NOT NULL
          AND published.published_at <= statement_timestamp()
      )
    ORDER BY address.building_id, address.is_primary DESC,
      address.postal_code NULLS LAST, address.id
  )
  SELECT building.id AS building_id, identifier.identifier_value AS bin,
    ${displayAddress("candidates")} AS address
  FROM candidates
  JOIN public.buildings AS building ON building.id = candidates.building_id
  JOIN public.building_identifiers AS identifier
    ON identifier.building_id = building.id
   AND identifier.identifier_type = 'bin'
   AND identifier.verified_at IS NOT NULL
  WHERE building.published_at IS NOT NULL
    AND building.published_at <= statement_timestamp()
  ORDER BY candidates.borough_code, ${normalized("candidates.house_number")},
    ${normalized("candidates.street_name")}, candidates.postal_code NULLS LAST,
    identifier.identifier_value, building.id
  LIMIT ${RESULT_WINDOW}
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function parseBorough(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5) return value;
  if (typeof value === "string") return BOROUGHS.get(value.trim().toLowerCase());
  return undefined;
}

function parseZip(value: unknown): string | null | undefined {
  if (value === undefined) return null;
  if (typeof value !== "string") return undefined;
  const zip = value.trim();
  return /^\d{5}$/.test(zip) ? zip : undefined;
}

function mergeFilter<T>(explicit: T | null | undefined, inferred: T | null): T | null | undefined {
  if (explicit === undefined) return undefined;
  if (explicit !== null && inferred !== null && explicit !== inferred) return undefined;
  return explicit ?? inferred;
}

function addressParts(value: unknown, boroughValue: unknown, zipValue: unknown): ValidatedQuery | null {
  const address = normalizeAddress(value);
  if (!address) return null;

  const explicitBorough = parseBorough(boroughValue);
  const explicitZip = parseZip(zipValue);
  if (explicitBorough === undefined || explicitZip === undefined) return null;

  let streetAddress = address;
  let inferredZip: string | null = null;
  let inferredBorough: number | null = null;

  const zipMatch = streetAddress.match(/(?:,\s*|\s+)(\d{5})$/);
  if (zipMatch) {
    inferredZip = zipMatch[1];
    streetAddress = streetAddress.slice(0, zipMatch.index).trim();
  }

  const stateMatch = streetAddress.match(/(?:,\s*|\s+)NY$/i);
  if (stateMatch) streetAddress = streetAddress.slice(0, stateMatch.index).trim();

  const boroughMatch = [...BOROUGHS.entries()]
    .sort(([left], [right]) => right.length - left.length)
    .find(([name]) => new RegExp(`(?:,\\s*|\\s+)${name.replace(" ", "\\s+")}$`, "i").test(streetAddress));
  if (boroughMatch) {
    inferredBorough = boroughMatch[1];
    streetAddress = streetAddress.slice(0, streetAddress.search(new RegExp(`(?:,\\s*|\\s+)${boroughMatch[0].replace(" ", "\\s+")}$`, "i"))).trim();
  }

  const borough = mergeFilter(explicitBorough, inferredBorough);
  const zip = mergeFilter(explicitZip, inferredZip);
  if (borough === undefined || zip === undefined || streetAddress.includes(",")) return null;

  const parts = streetAddress.match(/^(\d[\dA-Za-z/-]*)\s+(.+)$/);
  if (!parts || !/[A-Za-z]/.test(parts[2])) return null;

  return {
    kind: "address",
    houseNumber: parts[1].toLowerCase(),
    streetName: parts[2].trim().replace(/\s+/g, " ").toLowerCase(),
    borough,
    zip,
  };
}

function validateQuery(value: unknown): ValidatedQuery | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;

  if (value.kind === "bin" && hasOnlyKeys(value, ["kind", "bin"]) && typeof value.bin === "string") {
    const bin = binId(value.bin.trim());
    return bin ? { kind: "bin", bin } : null;
  }
  if (value.kind === "bbl" && hasOnlyKeys(value, ["kind", "bbl"]) && typeof value.bbl === "string") {
    const bbl = bblId(value.bbl.trim());
    return bbl ? { kind: "bbl", bbl } : null;
  }
  if (value.kind === "address" && hasOnlyKeys(value, ["kind", "address", "borough", "zip"])) {
    return addressParts(value.address, value.borough, value.zip);
  }
  return null;
}

function searchSql(query: ValidatedQuery) {
  if (query.kind === "bin") return { sql: BIN_SEARCH_SQL, parameters: [query.bin] };
  if (query.kind === "bbl") return { sql: BBL_SEARCH_SQL, parameters: [query.bbl] };
  return {
    sql: ADDRESS_SEARCH_SQL,
    parameters: [query.houseNumber, query.streetName, query.borough, query.zip],
  };
}

export async function executeCatalogBuildingSearch(
  request: unknown,
  execute: SearchExecutor,
): Promise<CatalogSearchResult> {
  const query = validateQuery(request);
  if (!query) return { kind: "invalid", matches: [] };

  try {
    const { sql, parameters } = searchSql(query);
    const result = await execute(sql, parameters);
    if (!Array.isArray(result.rows)) throw new Error("Invalid PostgreSQL result");

    const seen = new Set<string>();
    const matches = result.rows.flatMap((row) => {
      if (!isRecord(row) || typeof row.building_id !== "string" || seen.has(row.building_id)) return [];
      const bin = binId(row.bin);
      if (!bin || (row.address !== null && typeof row.address !== "string")) {
        throw new Error("Invalid catalog row");
      }
      seen.add(row.building_id);
      return [{
        bin,
        address: row.address || "Address not recorded",
        housing: "unknown" as const,
      }];
    }).slice(0, MAX_RESULTS);

    if (!matches.length) return { kind: "empty", matches: [] };
    const incomplete = result.rows.length > MAX_RESULTS;
    return matches.length > 1 || incomplete
      ? { kind: "ambiguous", matches, ...(incomplete ? { incomplete: true as const } : {}) }
      : { kind: "matches", matches };
  } catch (error) {
    console.error("Building catalog search failed", { code: safePostgresErrorCode(error) });
    return { kind: "unavailable", matches: [] };
  }
}
