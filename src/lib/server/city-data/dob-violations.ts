// DOB violations from the three DOB datasets, kept apart: the datasets overlap ("some violations
// are duplicated in both", per DOB), so their counts are never added together.
// BIS 3h2n-5cm9, OATH/ECB 6bgk-3dad and DOB NOW safety 855j-jady, all aggregated by Socrata.
import { bblId, binId } from "../../nyc-search.ts";
import type { BlockAdapter, BuildingContext } from "./contract.ts";
import { count, createHpdQuery, hpdSubjectKey, period, type HpdDependencies } from "./hpd-common.ts";
import { compactDate, keepOldest, label, lotOf, onKnownLot, knownBbls, withoutDashes } from "./records-common.ts";
import { optionalText } from "./socrata.ts";

export type DobSource = {
  id: "dob-bis" | "dob-ecb" | "dob-now";
  label: string;
  dataset: string;
  /** Violations the dataset still lists as active, whatever their age. */
  active: number;
  /** Active ones the dataset itself calls hazardous; null where the dataset has no such field. */
  activeHazardous: number | null;
  oldestActiveIssued: string | null;
  activeByType: Array<{ type: string; count: number }>;
  /**
   * Which date puts a not-active record into the five-year period. The datasets differ, so their
   * closed counts are not comparable with each other: BIS by disposition date (issue date where
   * none), ECB and DOB NOW by issue date (they publish no closing date).
   */
  closedBasis: "disposition_or_issue" | "issue";
  /** Not active, within the period: status as published and count. */
  closedInPeriod: Array<{ status: string; count: number }>;
  /** Records of this BIN on a tax lot the catalog does not list; not counted. */
  excludedRecords: number;
};

export type DobViolations = { sources: DobSource[] };

type Row = { lot: string | null; active: boolean; hazardous: boolean | null; type: string; status: string; count: number; first: string | null };

const typeLimit = 12;

function summarize(
  id: DobSource["id"], title: string, dataset: string, hasHazardField: boolean, closedBasis: DobSource["closedBasis"],
  rows: Row[], known: Set<string>,
): DobSource {
  const source: DobSource = {
    id, label: title, dataset, closedBasis, active: 0, activeHazardous: hasHazardField ? 0 : null,
    oldestActiveIssued: null, activeByType: [], closedInPeriod: [], excludedRecords: 0,
  };
  const types = new Map<string, number>();
  const closed = new Map<string, number>();
  for (const row of rows) {
    if (!onKnownLot(known, row.lot)) {
      source.excludedRecords += row.count;
      continue;
    }
    if (row.active) {
      source.active += row.count;
      if (row.hazardous && source.activeHazardous !== null) source.activeHazardous += row.count;
      source.oldestActiveIssued = keepOldest(source.oldestActiveIssued, row.first);
      types.set(row.type, (types.get(row.type) ?? 0) + row.count);
    } else {
      closed.set(row.status, (closed.get(row.status) ?? 0) + row.count);
    }
  }
  source.activeByType = [...types].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count).slice(0, typeLimit);
  source.closedInPeriod = [...closed].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count);
  return source;
}

export function createDobViolationsAdapter(dependencies: HpdDependencies): BlockAdapter<DobViolations> {
  return {
    subjectKey: hpdSubjectKey,
    async load(building: BuildingContext, signal: AbortSignal) {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const { from, to } = period((dependencies.now ?? Date.now)());
      const compact = withoutDashes(from);
      const query = createHpdQuery(dependencies, signal);
      const known = knownBbls(building);

      const [bis, ecb, now] = await Promise.all([
        // Closed ones count by the day of disposition; where DOB gives none, by the day of issue.
        query.run("3h2n-5cm9", 1_000, {
          select: "boro,block,lot,violation_category,violation_type,count(distinct isn_dob_bis_viol) AS n,min(issue_date) AS first",
          where: `bin='${bin}' AND (violation_category like '%ACTIVE%' OR disposition_date>='${compact}'`
            + ` OR (disposition_date IS NULL AND issue_date>='${compact}'))`,
          group: "boro,block,lot,violation_category,violation_type",
        }, (row): Row => {
          const category = optionalText(row.violation_category, 80)?.toUpperCase() ?? "";
          const active = category.includes("ACTIVE");
          return {
            lot: lotOf(row.boro, row.block, row.lot), active, hazardous: category.includes("HAZARDOUS"),
            type: label(row.violation_type),
            status: category.includes("DISMISSED") ? "Dismissed" : category.includes("RESOLVED") ? "Resolved" : "Status not stated",
            count: count(row.n), first: compactDate(row.first),
          };
        }),
        // ECB has no date of closing: closed summonses count by the day of issue.
        query.run("6bgk-3dad", 1_000, {
          select: "boro,block,lot,ecb_violation_status,hearing_status,severity,violation_type,"
            + "count(distinct ecb_violation_number) AS n,min(issue_date) AS first",
          where: `bin='${bin}' AND (ecb_violation_status='ACTIVE' OR issue_date>='${compact}')`,
          group: "boro,block,lot,ecb_violation_status,hearing_status,severity,violation_type",
        }, (row): Row => {
          const severity = optionalText(row.severity, 30)?.toUpperCase();
          return {
            lot: lotOf(row.boro, row.block, row.lot), active: row.ecb_violation_status === "ACTIVE",
            hazardous: severity === "HAZARDOUS" || severity === "CLASS - 1",
            type: label(row.violation_type), status: label(row.hearing_status),
            count: count(row.n), first: compactDate(row.first),
          };
        }),
        query.run("855j-jady", 1_000, {
          select: "bbl,violation_status,device_type,count(distinct violation_number) AS n,min(violation_issue_date) AS first",
          where: `bin='${bin}' AND (violation_status='Active' OR violation_issue_date>='${from}T00:00:00')`,
          group: "bbl,violation_status,device_type",
        }, (row): Row => ({
          lot: bblId(typeof row.bbl === "string" ? row.bbl : null), active: row.violation_status === "Active", hazardous: null,
          type: label(row.device_type), status: label(row.violation_status),
          count: count(row.n), first: compactDate(row.first),
        })),
      ]);

      const sources = [
        summarize("dob-bis", "DOB violations (BIS)", "3h2n-5cm9", true, "disposition_or_issue", bis, known),
        summarize("dob-ecb", "OATH/ECB summonses issued by DOB", "6bgk-3dad", true, "issue", ecb, known),
        summarize("dob-now", "DOB NOW safety violations", "855j-jady", false, "issue", now, known),
      ];
      // The count is internal (empty or not); the datasets overlap, so it is never shown as a total.
      const records = sources.reduce((sum, source) =>
        sum + source.active + source.closedInPeriod.reduce((all, item) => all + item.count, 0), 0);
      return {
        kind: "data", data: { sources }, recordCount: records, complete: query.complete(),
        sourceUpdatedAt: query.sourceUpdatedAt(), from, to,
      };
    },
  };
}
