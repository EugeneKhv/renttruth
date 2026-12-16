// DOHMH rodent inspections (p937-wjvj). DOHMH inspects properties it has reason to inspect, so a
// property with no records has NOT been shown to be free of rodents.
import { bblId, binId } from "../../nyc-search.ts";
import type { BlockAdapter, BuildingContext } from "./contract.ts";
import { count, createHpdQuery, date, hpdSubjectKey, period, type HpdDependencies } from "./hpd-common.ts";
import { keepNewest, knownBbls, onKnownLot, year } from "./records-common.ts";
import { optionalText } from "./socrata.ts";

/** Published inspection results, as ids. Anything new is "other". */
export const rodentResults = {
  "Passed": "passed",
  "Failed for Rat Activity": "active_signs",
  "Failed for Rat Activity and Other Reason": "active_signs_and_other",
  "Failed for Other Reason": "failed_other",
  "Bait applied": "bait_applied",
  "Monitoring visit": "monitoring",
  "Cleanup done": "cleanup_done",
  "Stoppage done": "stoppage_done",
} as const;
export type RodentResult = (typeof rodentResults)[keyof typeof rodentResults] | "other";
const activityResults = new Set<RodentResult>(["active_signs", "active_signs_and_other"]);

export type RodentInspections = {
  /** Visit records in the period: inspections and treatments alike, one per distinct visit date and time. */
  records: number;
  byResult: Array<{ result: RodentResult; count: number }>;
  /** Records whose result states active rat signs. */
  activeSigns: number;
  lastRecord: string | null;
  lastActiveSigns: string | null;
  byYear: Array<{ year: number; records: number; activeSigns: number }>;
  excludedRecords: number;
};

export function createDohmhRodentsAdapter(dependencies: HpdDependencies): BlockAdapter<RodentInspections> {
  return {
    subjectKey: hpdSubjectKey,
    async load(building: BuildingContext, signal: AbortSignal) {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const { from, to } = period((dependencies.now ?? Date.now)());
      const query = createHpdQuery(dependencies, signal);
      const known = knownBbls(building);
      const rows = await query.run("p937-wjvj", 500, {
        select: "bbl,result,date_extract_y(inspection_date) AS year,count(distinct inspection_date) AS n,max(inspection_date) AS last",
        where: `bin='${bin}' AND inspection_date>='${from}T00:00:00'`,
        group: "bbl,result,year",
      }, row => {
        const text = optionalText(row.result, 60);
        return {
          lot: bblId(typeof row.bbl === "string" ? row.bbl : null),
          result: (text !== null && Object.hasOwn(rodentResults, text) ? rodentResults[text as keyof typeof rodentResults] : "other") as RodentResult,
          year: year(row.year), count: count(row.n), last: date(row.last),
        };
      });
      const data: RodentInspections = {
        records: 0, byResult: [], activeSigns: 0, lastRecord: null, lastActiveSigns: null, byYear: [], excludedRecords: 0,
      };
      const results = new Map<RodentResult, number>();
      const years = new Map<number, { records: number; activeSigns: number }>();
      for (const row of rows) {
        if (!onKnownLot(known, row.lot)) {
          data.excludedRecords += row.count;
          continue;
        }
        const active = activityResults.has(row.result);
        data.records += row.count;
        results.set(row.result, (results.get(row.result) ?? 0) + row.count);
        data.lastRecord = keepNewest(data.lastRecord, row.last);
        const entry = years.get(row.year) ?? { records: 0, activeSigns: 0 };
        entry.records += row.count;
        if (active) {
          data.activeSigns += row.count;
          entry.activeSigns += row.count;
          data.lastActiveSigns = keepNewest(data.lastActiveSigns, row.last);
        }
        years.set(row.year, entry);
      }
      data.byResult = [...results].map(([result, n]) => ({ result, count: n })).sort((a, b) => b.count - a.count);
      data.byYear = [...years].map(([y, entry]) => ({ year: y, ...entry })).sort((a, b) => b.year - a.year);
      return {
        kind: "data", data, recordCount: data.records, complete: query.complete(),
        sourceUpdatedAt: query.sourceUpdatedAt(), from, to,
      };
    },
  };
}
