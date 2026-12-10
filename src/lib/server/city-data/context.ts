// Building facts come only from the publication view: unpublished buildings do not exist here.
import { bblId, binId, boroughName, formatAddress } from "../../nyc-search.ts";
import type { BuildingContext } from "./contract.ts";

type Query = (sql: string, parameters: string[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

const contextSql = `
  SELECT bin, base_bbl, mappluto_bbl, latitude, longitude, primary_address
  FROM public.catalog_public_building_profiles
  WHERE bin = $1
`;

function address(value: unknown, bin: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const { houseNumber, streetName, postalCode } = value as Record<string, unknown>;
  if (typeof houseNumber !== "string" || typeof streetName !== "string") return null;
  return formatAddress(`${houseNumber} ${streetName}`, boroughName(bin),
    typeof postalCode === "string" ? postalCode : "");
}

export function createContextLoader(query: Query) {
  return async function loadContext(bin: string): Promise<BuildingContext | null> {
    const { rows } = await query(contextSql, [bin]);
    const found = rows[0];
    if (!found || rows.length !== 1 || binId(found.bin) !== bin) return null;
    const { latitude, longitude } = found;
    return {
      bin,
      baseBbl: bblId(found.base_bbl),
      mapPlutoBbl: bblId(found.mappluto_bbl),
      coordinates: typeof latitude === "number" && typeof longitude === "number" ? { latitude, longitude } : null,
      address: address(found.primary_address, bin),
    };
  };
}
