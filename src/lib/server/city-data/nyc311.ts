// 311 service requests (erm2-nwe9). 311 is keyed by tax lot (BBL), not by building, so this block
// describes the TAX LOT. Many requests are the same events HPD and DOB also record; they are never
// added to those counts.
import type { BlockAdapter, BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import { count, createHpdQuery, period, type HpdDependencies } from "./hpd-common.ts";
import { label, year } from "./records-common.ts";
import { optionalText } from "./socrata.ts";
import { bblId } from "../../nyc-search.ts";

/** Category ids and the published 311 values behind them. The first match wins. */
export const nyc311CategoryRules: ReadonlyArray<readonly [category: string, condition: string]> = [
  ["noise", "complaint_type like 'Noise%'"],
  ["heat", "complaint_type='HEAT/HOT WATER'"],
  ["water_supply", "complaint_type in('Water System','Water Quality')"],
  ["plumbing", "complaint_type in('PLUMBING','WATER LEAK')"],
  ["unsanitary", "complaint_type='UNSANITARY CONDITION'"],
  ["garbage", "complaint_type in('Missed Collection','Dirty Condition','Illegal Dumping','Sanitation Condition')"],
  ["rodents", "complaint_type='Rodent'"],
  ["dob_requests", "agency='DOB'"],
  ["other_housing", "agency='HPD'"],
];
const categoryIds = new Set(nyc311CategoryRules.map(([category]) => category));
const scope = "(complaint_type like 'Noise%' OR complaint_type in('HEAT/HOT WATER','Water System','Water Quality',"
  + "'PLUMBING','WATER LEAK','UNSANITARY CONDITION','Missed Collection','Dirty Condition','Illegal Dumping',"
  + "'Sanitation Condition','Rodent') OR agency in('HPD','DOB'))";
const categoryColumn = "case("
  + nyc311CategoryRules.map(([category, condition]) => `${condition},'${category}'`).join(",")
  + ",true,'other') AS category";

export type Nyc311 = {
  /** The tax lot the requests were matched on. */
  lot: string;
  categories: Array<{
    category: string;
    agencies: string[];
    count: number;
    /** Requests 311 has not marked "Closed". */
    open: number;
    byYear: Array<{ year: number; count: number }>;
  }>;
};

/** 311 has no BIN. One unambiguous tax lot is needed; two different ones in the catalog are not guessed between. */
export function lotOnlyKey(building: BuildingContext): string | null {
  const { baseBbl, mapPlutoBbl } = building;
  if (baseBbl && mapPlutoBbl && baseBbl !== mapPlutoBbl) return null;
  return bblId(baseBbl ?? mapPlutoBbl);
}

export function createNyc311Adapter(dependencies: HpdDependencies): BlockAdapter<Nyc311> {
  return {
    subjectKey: lotOnlyKey,
    async load(building: BuildingContext, signal: AbortSignal) {
      const lot = lotOnlyKey(building);
      if (!lot) return { kind: "not_applicable", reason: "no_identifier" };
      const { from, to } = period((dependencies.now ?? Date.now)());
      const query = createHpdQuery(dependencies, signal);
      const rows = await query.run("erm2-nwe9", 600, {
        select: `${categoryColumn},agency,status,date_extract_y(created_date) AS year,count(distinct unique_key) AS n`,
        where: `bbl='${lot}' AND created_date>='${from}T00:00:00' AND ${scope}`,
        group: "category,agency,status,year",
      }, row => {
        if (typeof row.category !== "string" || !categoryIds.has(row.category) && row.category !== "other") {
          throw new SourceError("schema");
        }
        return {
          category: row.category, agency: label(row.agency), closed: optionalText(row.status, 30) === "Closed",
          year: year(row.year), count: count(row.n),
        };
      });
      const categories = new Map<string, Nyc311["categories"][number] & { agencySet: Set<string>; years: Map<number, number> }>();
      for (const row of rows) {
        let entry = categories.get(row.category);
        if (!entry) {
          categories.set(row.category, entry = {
            category: row.category, agencies: [], count: 0, open: 0, byYear: [], agencySet: new Set(), years: new Map(),
          });
        }
        entry.count += row.count;
        if (!row.closed) entry.open += row.count;
        entry.agencySet.add(row.agency);
        entry.years.set(row.year, (entry.years.get(row.year) ?? 0) + row.count);
      }
      const list = [...categories.values()].map(({ agencySet, years, ...entry }) => ({
        ...entry,
        agencies: [...agencySet].sort(),
        byYear: [...years].map(([y, n]) => ({ year: y, count: n })).sort((a, b) => b.year - a.year),
      })).sort((a, b) => b.count - a.count);
      return {
        kind: "data", data: { lot, categories: list }, recordCount: list.reduce((sum, entry) => sum + entry.count, 0),
        complete: query.complete(), sourceUpdatedAt: query.sourceUpdatedAt(), from, to,
      };
    },
  };
}
