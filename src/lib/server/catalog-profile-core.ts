import { bblId, binId, formatAddress } from "../nyc-search.ts";
import { safePostgresErrorCode } from "./postgres-error-code.ts";

type ProfileRow = {
  bin: string;
  base_bbl: string | null;
  mappluto_bbl: string | null;
  latitude: number | null;
  longitude: number | null;
  primary_address: unknown;
  addresses: unknown;
  sources: unknown;
};
type ProfileExecutor = (
  sql: string,
  parameters: string[],
) => Promise<{ rows: ProfileRow[] }>;

type AddressDetail = {
  houseNumber: string;
  streetName: string;
  boroughCode: number;
  borough: string;
  zip: string | null;
  sourceName: string;
  sourceUpdatedAt: string | null;
};

type CatalogSource = {
  label: string;
  url: string;
  updatedAt: string | null;
};

export type CatalogBuildingProfile = {
  kind: "building";
  bin: string;
  primaryAddress: string | null;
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
};

export type CatalogBuildingProfileResult =
  | CatalogBuildingProfile
  | { kind: "invalid" }
  | { kind: "unavailable" }
  | null;

const PROFILE_BY_BIN_SQL = `
  SELECT bin, base_bbl, mappluto_bbl, latitude, longitude,
    primary_address, addresses, sources
  FROM public.catalog_public_building_profiles
  WHERE bin = $1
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

function addressDetails(value: unknown): AddressDetail[] {
  if (!Array.isArray(value)) throw new Error("Invalid catalog profile addresses");
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error("Invalid catalog profile address");
    const boroughCode = entry.boroughCode;
    if (typeof boroughCode !== "number" || !Number.isInteger(boroughCode)) {
      throw new Error("Invalid catalog profile borough");
    }
    const borough = boroughNames.get(boroughCode);
    if (!borough) {
      throw new Error("Invalid catalog profile address details");
    }
    const zip = optionalString(entry.postalCode);
    if (zip !== null && !/^\d{5}$/.test(zip)) throw new Error("Invalid catalog profile ZIP");

    return {
      houseNumber: requiredString(entry.houseNumber),
      streetName: requiredString(entry.streetName),
      boroughCode,
      borough,
      zip,
      sourceName: requiredString(entry.sourceName),
      sourceUpdatedAt: timestamp(entry.sourceUpdatedAt, true),
    };
  });
}

function sourceDetails(value: unknown): Array<{ sourceName: string; updatedAt: string | null }> {
  if (!Array.isArray(value)) throw new Error("Invalid catalog profile sources");
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error("Invalid catalog profile source");
    return {
      sourceName: requiredString(entry.sourceName),
      updatedAt: timestamp(entry.sourceUpdatedAt, true),
    };
  });
}

function sourceSummaries(sources: Array<{ sourceName: string; updatedAt: string | null }>): CatalogSource[] {
  const summaries = new Map<string, CatalogSource>();
  for (const source of sources) {
    const knownSource = knownSources.get(source.sourceName);
    if (!knownSource) continue;
    const current = summaries.get(source.sourceName);
    if (!current || (source.updatedAt !== null &&
        (current.updatedAt === null || source.updatedAt > current.updatedAt))) {
      summaries.set(source.sourceName, {
        ...knownSource,
        updatedAt: source.updatedAt,
      });
    }
  }
  return [...summaries.values()].sort((left, right) => left.label.localeCompare(right.label));
}

function profileFromRow(value: unknown, requestedBin: string): CatalogBuildingProfile {
  if (!isRecord(value)) throw new Error("Invalid catalog profile row");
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
  const primary = value.primary_address === null ? null : addressDetails([value.primary_address])[0];
  const sources = sourceSummaries(sourceDetails(value.sources));
  const boroughCodes = new Set(addresses.map(({ boroughCode }) => boroughCode));
  const zips = new Set(addresses.map(({ zip }) => zip));
  const borough = boroughCodes.size === 1 ? boroughNames.get(addresses[0].boroughCode) ?? null : null;
  const zip = zips.size === 1 ? addresses[0].zip : null;

  return {
    kind: "building",
    bin,
    primaryAddress: primary
      ? formatAddress(`${primary.houseNumber} ${primary.streetName}`, primary.borough, primary.zip ?? "")
      : null,
    addresses: addresses.map(({ houseNumber, streetName, borough, zip }) =>
      formatAddress(`${houseNumber} ${streetName}`, borough, zip ?? "")),
    addressDetails: addresses,
    borough,
    zip,
    baseBbl,
    mapPlutoBbl,
    coordinates,
    year: null,
    roofHeight: null,
    registered: null,
    sources,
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
