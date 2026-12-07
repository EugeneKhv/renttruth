import { binId } from "../nyc-search.ts";
import { safePostgresErrorCode } from "./postgres-error-code.ts";

const MAX_RESULTS = 8;
const BOROUGHS = new Map([
  ["manhattan", 1],
  ["bronx", 2],
  ["brooklyn", 3],
  ["queens", 4],
  ["staten island", 5],
]);

type ValidatedQuery = {
  prefix: string;
  upperBound: string;
  borough: number | null;
  zipPrefix: string | null;
};
type AutocompleteRow = { building_id: string; bin: string; address: string };
type SearchExecutor = (
  sql: string,
  parameters: Array<string | number | null>,
) => Promise<{ rows: AutocompleteRow[] }>;

export type AddressAutocompleteResult =
  | { kind: "matches"; matches: Array<{ bin: string; address: string }> }
  | { kind: "empty" | "invalid"; matches: [] }
  | { kind: "unavailable"; matches: [] };

const boroughName = (column: string) => `case ${column}.borough_code
  when 1 then 'Manhattan'
  when 2 then 'Bronx'
  when 3 then 'Brooklyn'
  when 4 then 'Queens'
  when 5 then 'Staten Island'
end`;

export const ADDRESS_AUTOCOMPLETE_SQL = `
  WITH matching_addresses AS MATERIALIZED (
    SELECT address.building_id, address.borough_code, address.house_number,
      address.street_name, address.postal_code, address.is_primary, address.id,
      address.normalized_prefix_address
    FROM public.building_addresses AS address
    JOIN public.buildings AS published
      ON published.id = address.building_id
     AND published.published_at IS NOT NULL
     AND published.published_at <= statement_timestamp()
    WHERE address.normalized_prefix_address ~>=~ $1
      AND address.normalized_prefix_address ~<~ $2
      AND ($3::smallint IS NULL OR address.borough_code = $3)
      AND ($4::text IS NULL OR address.postal_code LIKE $4 || '%')
  ),
  candidates AS (
    SELECT DISTINCT ON (matching_addresses.building_id)
      matching_addresses.building_id, matching_addresses.borough_code,
      matching_addresses.house_number, matching_addresses.street_name,
      matching_addresses.postal_code, matching_addresses.normalized_prefix_address
    FROM matching_addresses
    ORDER BY matching_addresses.building_id, matching_addresses.is_primary DESC,
      matching_addresses.borough_code, matching_addresses.normalized_prefix_address,
      matching_addresses.postal_code NULLS LAST, matching_addresses.id
  )
  SELECT building.id AS building_id, identifier.identifier_value AS bin,
    concat_ws(', ',
      concat_ws(' ', nullif(btrim(candidates.house_number), ''), nullif(btrim(candidates.street_name), '')),
      ${boroughName("candidates")},
      case when candidates.postal_code is null then 'NY' else 'NY ' || candidates.postal_code end
    ) AS address
  FROM candidates
  JOIN public.buildings AS building
    ON building.id = candidates.building_id
   AND building.published_at IS NOT NULL
   AND building.published_at <= statement_timestamp()
  JOIN public.building_identifiers AS identifier
    ON identifier.building_id = building.id
   AND identifier.identifier_type = 'bin'
   AND identifier.verified_at IS NOT NULL
  ORDER BY candidates.borough_code, candidates.normalized_prefix_address,
    candidates.postal_code NULLS LAST, identifier.identifier_value, building.id
  LIMIT ${MAX_RESULTS}
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boroughAtEnd(value: string) {
  return [...BOROUGHS.entries()]
    .sort(([left], [right]) => right.length - left.length)
    .find(([name]) => new RegExp(`(?:,\\s*|\\s+)${name.replace(" ", "\\s+")}$`, "i").test(value));
}

function validateQuery(value: unknown): ValidatedQuery | null {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "query") ||
    typeof value.query !== "string" || value.query.length > 200 ||
    /[\u0000-\u001f\u007f]/.test(value.query)) return null;

  let input = value.query.trim().replace(/\s+/g, " ");
  if (input.length < 3 || !/^\d/.test(input) || !/^[\dA-Za-z\s#.,/'’\-]+$/.test(input)) return null;

  input = input.replace(/,\s*$/, "").replace(/\s+(?:(?:APT\.?|APARTMENT|UNIT|SUITE)\s+|#\s*)[\w-]*$/i, "").trim();

  let zipPrefix: string | null = null;
  const zipMatch = input.match(/(?:,\s*|\s+)(\d{1,5})$/);
  if (zipMatch) {
    const withoutZip = input.slice(0, zipMatch.index).trim();
    if (/\bNY$/i.test(withoutZip) || boroughAtEnd(withoutZip) || input.includes(",")) {
      zipPrefix = zipMatch[1];
      input = withoutZip;
    }
  }

  input = input.replace(/(?:,\s*|\s+)NY$/i, "").trim();
  const borough = boroughAtEnd(input);
  let boroughCode: number | null = null;
  if (borough) {
    boroughCode = borough[1];
    input = input.slice(0, input.search(new RegExp(`(?:,\\s*|\\s+)${borough[0].replace(" ", "\\s+")}$`, "i"))).trim();
  }

  const prefix = input.replace(/,/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  if (prefix.length < 3 || !/^\d/.test(prefix)) return null;
  const prefixCharacters = Array.from(prefix);
  const lastCharacter = prefixCharacters.pop();
  const lastCodePoint = lastCharacter?.codePointAt(0);
  if (lastCodePoint === undefined || lastCodePoint === 0x10ffff) return null;
  const upperBound = `${prefixCharacters.join("")}${String.fromCodePoint(lastCodePoint + 1)}`;
  return { prefix, upperBound, borough: boroughCode, zipPrefix };
}

export async function executeCatalogAddressAutocomplete(
  request: unknown,
  execute: SearchExecutor,
): Promise<AddressAutocompleteResult> {
  const query = validateQuery(request);
  if (!query) return { kind: "invalid", matches: [] };

  try {
    const result = await execute(ADDRESS_AUTOCOMPLETE_SQL, [
      query.prefix,
      query.upperBound,
      query.borough,
      query.zipPrefix,
    ]);
    if (!Array.isArray(result.rows)) throw new Error("Invalid PostgreSQL result");

    const seen = new Set<string>();
    const matches = result.rows.flatMap((row) => {
      if (!isRecord(row) || typeof row.building_id !== "string" || seen.has(row.building_id)) return [];
      const bin = binId(row.bin);
      if (!bin || typeof row.address !== "string") throw new Error("Invalid catalog row");
      seen.add(row.building_id);
      return [{ bin, address: row.address }];
    }).slice(0, MAX_RESULTS);

    return matches.length ? { kind: "matches", matches } : { kind: "empty", matches: [] };
  } catch (error) {
    console.error("Building address autocomplete failed", { code: safePostgresErrorCode(error) });
    return { kind: "unavailable", matches: [] };
  }
}
