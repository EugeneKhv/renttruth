// HPD complaints (ygpa-z7cr), one source row per problem, aggregated by Socrata.
// A complaint can hold several problems, so complaints are counted by distinct id.
// Apartment numbers, descriptions and rows are never requested.
import { binId } from "../../nyc-search.ts";
import type { BlockAdapter, BuildingContext } from "./contract.ts";
import {
  count, createHpdQuery, hpdIdentity, hpdSubjectKey, id, lotOnlyCondition, period,
  type HpdDependencies, type HpdIdentity,
} from "./hpd-common.ts";
import { SourceError } from "./errors.ts";
import { optionalText } from "./socrata.ts";

/**
 * Category ids and the HPD classifier values behind them (major, minor and problem
 * code as published). The first match wins; anything new is "unrecognized".
 */
export const complaintCategoryRules: ReadonlyArray<readonly [category: string, condition: string]> = [
  ["heat", "major_category='HEAT/HOT WATER'"],
  ["rodents", "minor_category='PESTS' AND problem_code in('MICE','RATS')"],
  ["pests", "minor_category='PESTS'"],
  ["mold", "minor_category in('MOLD','DAMP SPOT')"],
  ["plumbing", "major_category in('PLUMBING','WATER LEAK')"],
  ["electric", "major_category='ELECTRIC'"],
  ["elevator", "major_category='ELEVATOR'"],
  ["structure", "major_category in('PAINT/PLASTER','DOOR/WINDOW','FLOORING/STAIRS')"],
  ["sanitation", "major_category='UNSANITARY CONDITION'"],
  ["appliance", "major_category='APPLIANCE'"],
  ["safety", "major_category in('SAFETY','LINE OF TRAVEL')"],
  ["outside", "major_category='OUTSIDE BUILDING'"],
  ["general", "major_category='GENERAL'"],
];

export type HpdComplaints = {
  identity: HpdIdentity;
  /** Null when no verified HPD record exists: absence of numbers is not zero. */
  totals: null | {
    complaints: number;
    byStatus: { open: number; closed: number; unknown: number };
    byYear: Array<{ year: number; count: number }>;
    byCategory: Array<{ category: string; count: number }>;
  };
  /** Complaints on the tax lot that name no building. */
  lotOnly: number | null;
};

const categoryColumn = "case("
  + complaintCategoryRules.map(([category, condition]) => `${condition},'${category}'`).join(",")
  + ",true,'unrecognized') AS category";
const categories = new Set([...complaintCategoryRules.map(([category]) => category), "unrecognized"]);

export function createHpdComplaintsAdapter(dependencies: HpdDependencies): BlockAdapter<HpdComplaints> {
  return {
    subjectKey: hpdSubjectKey,
    async load(building: BuildingContext, signal: AbortSignal) {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const { from, to } = period((dependencies.now ?? Date.now)());
      const query = createHpdQuery(dependencies, signal);
      // Confirmed duplicates are excluded; a problem without the flag is not one.
      const inScope = `received_date>='${from}T00:00:00'`
        + " AND (problem_duplicate_flag IS NULL OR problem_duplicate_flag!='Y')";
      // One request serves the building and the lot-only count: `own` tells them apart.
      const lotOnly = building.baseBbl ? ` OR (${lotOnlyCondition(building.baseBbl, false)})` : "";
      const where = `(bin=${bin}${lotOnly}) AND ${inScope}`;
      const ownWhere = `bin=${bin} AND ${inScope}`;

      const [identity, totalRows, categoryRows] = await Promise.all([
        hpdIdentity(query, building, dependencies),
        query.run("ygpa-z7cr", 1_000, {
          select: `building_id,bin=${bin} AS own,date_extract_y(received_date) AS year,complaint_status,`
            + "count(distinct complaint_id) AS n",
          where,
          group: "building_id,own,year,complaint_status",
        }, row => {
          const status = optionalText(row.complaint_status, 20);
          return {
            own: row.own === true,
            buildingId: id(row.building_id),
            year: count(row.year),
            status: status === "OPEN" ? "open" as const : status === "CLOSE" ? "closed" as const : "unknown" as const,
            count: count(row.n),
          };
        }),
        query.run("ygpa-z7cr", 500, {
          select: `building_id,${categoryColumn},count(distinct complaint_id) AS n`,
          where: ownWhere,
          group: "building_id,category",
        }, row => {
          if (typeof row.category !== "string" || !categories.has(row.category)) throw new SourceError("schema");
          return { buildingId: id(row.building_id), category: row.category, count: count(row.n) };
        }),
      ]);

      const verified = new Set(identity.buildingIds);
      const byStatus = { open: 0, closed: 0, unknown: 0 };
      const years = new Map<number, number>();
      let complaints = 0;
      let excludedRecords = 0;
      let lotOnlyCount = 0;
      for (const row of totalRows) {
        if (!row.own) {
          lotOnlyCount += row.count;
          continue;
        }
        if (!verified.has(row.buildingId)) {
          excludedRecords += row.count;
          continue;
        }
        // One complaint has one date and status, so these groups do not overlap.
        complaints += row.count;
        byStatus[row.status] += row.count;
        years.set(row.year, (years.get(row.year) ?? 0) + row.count);
      }
      const byCategory = new Map<string, number>();
      for (const row of categoryRows) {
        if (verified.has(row.buildingId)) byCategory.set(row.category, (byCategory.get(row.category) ?? 0) + row.count);
      }

      const data: HpdComplaints = {
        identity: { ...identity, excludedRecords },
        totals: identity.state === "verified" ? {
          complaints,
          byStatus,
          byYear: [...years].map(([year, count]) => ({ year, count })).sort((a, b) => b.year - a.year),
          byCategory: [...byCategory].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count),
        } : null,
        lotOnly: building.baseBbl ? lotOnlyCount : null,
      };
      return {
        kind: "data", data, recordCount: complaints, complete: query.complete(),
        sourceUpdatedAt: query.sourceUpdatedAt(), from, to,
      };
    },
  };
}
