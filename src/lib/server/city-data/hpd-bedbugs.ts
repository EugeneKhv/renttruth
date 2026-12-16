// HPD Bedbug Reporting (wz6d-d3jb): the annual report an owner files under Local Law 69 of 2017.
// It is self-reported by the owner, from tenants' accounts. It is not an inspection result.
import { binId } from "../../nyc-search.ts";
import type { BlockAdapter, BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import {
  createHpdQuery, date, hpdIdentity, hpdSubjectKey, id, period, type HpdDependencies, type HpdIdentity,
} from "./hpd-common.ts";
import { optionalCount } from "./socrata.ts";

export type BedbugFiling = {
  periodStart: string | null;
  periodEnd: string | null;
  filedOn: string | null;
  /** Dwelling units in the building, as the owner reported them. */
  dwellingUnits: number | null;
  /** Units the owner reports as infested during the period. */
  infestedUnits: number | null;
  eradicatedUnits: number | null;
  reinfestedUnits: number | null;
};

export type HpdBedbugs = {
  identity: HpdIdentity;
  /** Null when no verified HPD record exists: absence of filings is not "no bedbugs". */
  filings: BedbugFiling[] | null;
};

const maxFilings = 30;

export function createHpdBedbugsAdapter(dependencies: HpdDependencies): BlockAdapter<HpdBedbugs> {
  return {
    subjectKey: hpdSubjectKey,
    async load(building: BuildingContext, signal: AbortSignal) {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const { from, to } = period((dependencies.now ?? Date.now)());
      const query = createHpdQuery(dependencies, signal);
      const [identity, rows] = await Promise.all([
        hpdIdentity(query, building, dependencies),
        query.run("wz6d-d3jb", maxFilings, {
          select: "building_id,of_dwelling_units,infested_dwelling_unit_count,eradicated_unit_count,"
            + "re_infested_dwelling_unit,filing_date,filing_period_start_date,filling_period_end_date",
          where: `bin='${bin}' AND filling_period_end_date>='${from}T00:00:00'`,
          order: "filling_period_end_date DESC,filing_date DESC",
        }, row => {
          const buildingId = id(row.building_id);
          if (!buildingId) throw new SourceError("schema");
          return {
            buildingId,
            filing: {
              periodStart: date(row.filing_period_start_date), periodEnd: date(row.filling_period_end_date),
              filedOn: date(row.filing_date), dwellingUnits: optionalCount(row.of_dwelling_units),
              infestedUnits: optionalCount(row.infested_dwelling_unit_count),
              eradicatedUnits: optionalCount(row.eradicated_unit_count),
              reinfestedUnits: optionalCount(row.re_infested_dwelling_unit),
            } satisfies BedbugFiling,
          };
        }),
      ]);
      const verified = new Set(identity.buildingIds);
      let excluded = 0;
      // A second filing for the same period replaces the first (HPD: "the active final submission").
      const periods = new Map<string, BedbugFiling>();
      for (const { buildingId, filing } of rows) {
        if (!verified.has(buildingId)) {
          excluded += 1;
          continue;
        }
        const key = `${buildingId}|${filing.periodStart}|${filing.periodEnd}`;
        const found = periods.get(key);
        if (!found || (filing.filedOn ?? "") > (found.filedOn ?? "")) periods.set(key, filing);
      }
      const filings = identity.state === "verified"
        ? [...periods.values()].sort((a, b) => (b.periodEnd ?? "").localeCompare(a.periodEnd ?? "")) : null;
      return {
        kind: "data",
        data: { identity: { ...identity, excludedRecords: excluded }, filings },
        recordCount: filings?.length ?? 0, complete: query.complete(),
        sourceUpdatedAt: query.sourceUpdatedAt(), from, to,
      };
    },
  };
}
