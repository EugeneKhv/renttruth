import { bblId, binId, formatAddress } from "../nyc-search.ts";
import { safePostgresErrorCode } from "./postgres-error-code.ts";

type ProfileRow = {
  building_id: string;
  bin: string;
  base_bbl: string | null;
  mappluto_bbl: string | null;
  latitude: number | null;
  longitude: number | null;
  addresses: unknown;
  provenance: unknown;
};
type ProfileExecutor = (
  sql: string,
  parameters: string[],
) => Promise<{ rows: ProfileRow[] }>;

type AddressDetail = {
  id: string;
  houseNumber: string;
  streetName: string;
  boroughCode: number;
  borough: string;
  zip: string | null;
  isPrimary: boolean;
  sourceName: string;
  sourceRecordId: string | null;
  sourceUpdatedAt: string | null;
  retrievedAt: string;
};

type ProvenanceDetail = {
  recordType: string;
  sourceName: string;
  sourceRecordId: string | null;
  sourceUpdatedAt: string | null;
  retrievedAt: string;
};

type CatalogSource = {
  label: string;
  url: string;
  retrievedAt: string;
};

export type CatalogBuildingProfile = {
  kind: "building";
  id: string;
  bin: string;
  addresses: string[];
  addressDetails: AddressDetail[];
  borough: string | null;
  zip: string | null;
  baseBbl: string | null;
  mapPlutoBbl: string | null;
  coordinates: { latitude: number; longitude: number } | null;
  year: null;
  roofHeight: null;
  registered: null;
  sources: CatalogSource[];
  provenance: ProvenanceDetail[];
};

export type CatalogBuildingProfileResult =
  | CatalogBuildingProfile
  | { kind: "invalid" }
  | { kind: "unavailable" }
  | null;

const PROFILE_BY_BIN_SQL = `
  SELECT building.id::text AS building_id,
    bin.identifier_value AS bin,
    base.identifier_value AS base_bbl,
    mappluto.identifier_value AS mappluto_bbl,
    building.latitude,
    building.longitude,
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', address.id::text,
        'houseNumber', address.house_number,
        'streetName', address.street_name,
        'boroughCode', address.borough_code,
        'borough', CASE address.borough_code
          WHEN 1 THEN 'Manhattan'
          WHEN 2 THEN 'Bronx'
          WHEN 3 THEN 'Brooklyn'
          WHEN 4 THEN 'Queens'
          WHEN 5 THEN 'Staten Island'
        END,
        'zip', address.postal_code,
        'isPrimary', address.is_primary,
        'sourceName', address.source_name,
        'sourceRecordId', address.source_record_id,
        'sourceUpdatedAt', address.source_updated_at,
        'retrievedAt', address.retrieved_at
      ) ORDER BY address.is_primary DESC, address.borough_code,
        lower(regexp_replace(btrim(address.house_number), '[[:space:]]+', ' ', 'g')),
        lower(regexp_replace(btrim(address.street_name), '[[:space:]]+', ' ', 'g')),
        address.postal_code NULLS LAST, address.id)
      FROM public.building_addresses AS address
      WHERE address.building_id = building.id
    ), '[]'::jsonb) AS addresses,
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'recordType', source.record_type,
        'sourceName', source.source_name,
        'sourceRecordId', source.source_record_id,
        'sourceUpdatedAt', source.source_updated_at,
        'retrievedAt', source.retrieved_at
      ) ORDER BY source.record_type, source.source_name,
        source.source_record_id NULLS FIRST, source.retrieved_at)
      FROM (
        SELECT 'building'::text AS record_type, building.source_name,
          building.source_record_id, building.source_updated_at, building.retrieved_at
        UNION ALL
        SELECT identifier.identifier_type, identifier.source_name,
          identifier.source_record_id, identifier.source_updated_at, identifier.retrieved_at
        FROM public.building_identifiers AS identifier
        WHERE identifier.building_id = building.id
        UNION ALL
        SELECT 'address'::text, address.source_name,
          address.source_record_id, address.source_updated_at, address.retrieved_at
        FROM public.building_addresses AS address
        WHERE address.building_id = building.id
      ) AS source
    ), '[]'::jsonb) AS provenance
  FROM public.buildings AS building
  JOIN public.building_identifiers AS bin
    ON bin.building_id = building.id
   AND bin.identifier_type = 'bin'
   AND bin.verified_at IS NOT NULL
  LEFT JOIN public.building_identifiers AS base
    ON base.building_id = building.id
   AND base.identifier_type = 'base_bbl'
  LEFT JOIN public.building_identifiers AS mappluto
    ON mappluto.building_id = building.id
   AND mappluto.identifier_type = 'mappluto_bbl'
  WHERE building.published_at IS NOT NULL
    AND building.published_at <= statement_timestamp()
    AND bin.identifier_value = $1
`;

const boroughNames = new Map([
  [1, "Manhattan"],
  [2, "Bronx"],
  [3, "Brooklyn"],
  [4, "Queens"],
  [5, "Staten Island"],
]);

const knownSources = new Map([
  ["NYC BUILDING (5zhs-2jue)", {
    label: "NYC BUILDING",
    url: "https://data.cityofnewyork.us/d/5zhs-2jue",
  }],
  ["NYC BUILDING_P (u9wf-3gbt)", {
    label: "NYC BUILDING_P",
    url: "https://data.cityofnewyork.us/d/u9wf-3gbt",
  }],
  ["NYC PAD (bc8t-ecyu)", {
    label: "NYC PAD",
    url: "https://data.cityofnewyork.us/d/bc8t-ecyu",
  }],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Invalid catalog profile string");
  return value;
}

function optionalString(value: unknown): string | null {
  if (value === null) return null;
  return requiredString(value);
}

function timestamp(value: unknown, nullable = false): string | null {
  if (nullable && value === null) return null;
  const date = value instanceof Date
    ? value
    : typeof value === "string"
      ? new Date(value)
      : null;
  if (!date || !Number.isFinite(date.getTime())) throw new Error("Invalid catalog profile timestamp");
  return date.toISOString();
}

function requiredTimestamp(value: unknown): string {
  const parsed = timestamp(value);
  if (parsed === null) throw new Error("Missing catalog profile timestamp");
  return parsed;
}

function addressDetails(value: unknown): AddressDetail[] {
  if (!Array.isArray(value)) throw new Error("Invalid catalog profile addresses");
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error("Invalid catalog profile address");
    const boroughCode = entry.boroughCode;
    if (typeof boroughCode !== "number" || !Number.isInteger(boroughCode)) {
      throw new Error("Invalid catalog profile borough");
    }
    const borough = boroughNames.get(boroughCode);
    if (!borough || entry.borough !== borough || typeof entry.isPrimary !== "boolean") {
      throw new Error("Invalid catalog profile address details");
    }
    const zip = optionalString(entry.zip);
    if (zip !== null && !/^\d{5}$/.test(zip)) throw new Error("Invalid catalog profile ZIP");

    return {
      id: requiredString(entry.id),
      houseNumber: requiredString(entry.houseNumber),
      streetName: requiredString(entry.streetName),
      boroughCode,
      borough,
      zip,
      isPrimary: entry.isPrimary,
      sourceName: requiredString(entry.sourceName),
      sourceRecordId: optionalString(entry.sourceRecordId),
      sourceUpdatedAt: timestamp(entry.sourceUpdatedAt, true),
      retrievedAt: requiredTimestamp(entry.retrievedAt),
    };
  });
}

function provenanceDetails(value: unknown): ProvenanceDetail[] {
  if (!Array.isArray(value)) throw new Error("Invalid catalog profile provenance");
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error("Invalid catalog profile source");
    return {
      recordType: requiredString(entry.recordType),
      sourceName: requiredString(entry.sourceName),
      sourceRecordId: optionalString(entry.sourceRecordId),
      sourceUpdatedAt: timestamp(entry.sourceUpdatedAt, true),
      retrievedAt: requiredTimestamp(entry.retrievedAt),
    };
  });
}

function sourceSummaries(provenance: ProvenanceDetail[]): CatalogSource[] {
  const summaries = new Map<string, CatalogSource>();
  for (const source of provenance) {
    const knownSource = knownSources.get(source.sourceName);
    if (!knownSource) continue;
    const current = summaries.get(source.sourceName);
    if (!current || source.retrievedAt > current.retrievedAt) {
      summaries.set(source.sourceName, {
        ...knownSource,
        retrievedAt: source.retrievedAt,
      });
    }
  }
  return [...summaries.values()].sort((left, right) => left.label.localeCompare(right.label));
}

function profileFromRow(value: unknown, requestedBin: string): CatalogBuildingProfile {
  if (!isRecord(value)) throw new Error("Invalid catalog profile row");
  const id = requiredString(value.building_id);
  const bin = binId(value.bin);
  if (!bin || bin !== requestedBin) throw new Error("Invalid catalog profile BIN");

  const baseBbl = value.base_bbl === null ? null : bblId(value.base_bbl);
  const mapPlutoBbl = value.mappluto_bbl === null ? null : bblId(value.mappluto_bbl);
  if ((value.base_bbl !== null && !baseBbl) || (value.mappluto_bbl !== null && !mapPlutoBbl)) {
    throw new Error("Invalid catalog profile BBL");
  }

  const latitude = value.latitude;
  const longitude = value.longitude;
  let coordinates: CatalogBuildingProfile["coordinates"];
  if (latitude === null && longitude === null) {
    coordinates = null;
  } else if (typeof latitude === "number" && Number.isFinite(latitude) &&
    typeof longitude === "number" && Number.isFinite(longitude) &&
    latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180) {
    coordinates = { latitude, longitude };
  } else {
    throw new Error("Invalid catalog profile coordinates");
  }
  const addresses = addressDetails(value.addresses);
  const provenance = provenanceDetails(value.provenance);

  return {
    kind: "building",
    id,
    bin,
    addresses: addresses.map(({ houseNumber, streetName, borough, zip }) =>
      formatAddress(`${houseNumber} ${streetName}`, borough, zip ?? "")),
    addressDetails: addresses,
    borough: addresses[0]?.borough ?? null,
    zip: addresses[0]?.zip ?? null,
    baseBbl,
    mapPlutoBbl,
    coordinates,
    year: null,
    roofHeight: null,
    registered: null,
    sources: sourceSummaries(provenance),
    provenance,
  };
}

export async function executeCatalogBuildingProfile(
  value: unknown,
  execute: ProfileExecutor,
): Promise<CatalogBuildingProfileResult> {
  const bin = typeof value === "string" ? binId(value.trim()) : null;
  if (!bin) return { kind: "invalid" };

  try {
    const result = await execute(PROFILE_BY_BIN_SQL, [bin]);
    if (!Array.isArray(result.rows)) throw new Error("Invalid PostgreSQL profile result");
    if (!result.rows.length) return null;
    if (result.rows.length !== 1) throw new Error("Catalog BIN is not unique");
    return profileFromRow(result.rows[0], bin);
  } catch (error) {
    console.error("Building catalog profile failed", { code: safePostgresErrorCode(error) });
    return { kind: "unavailable" };
  }
}
