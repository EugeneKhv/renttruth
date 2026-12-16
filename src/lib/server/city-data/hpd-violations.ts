// HPD violations (wvxf-dwi5), aggregated by Socrata. No violation rows, apartment
// numbers or descriptions written for a particular unit are ever requested.
import { binId } from "../../nyc-search.ts";
import type { BlockAdapter, BuildingContext } from "./contract.ts";
import {
  count, createHpdQuery, date, hpdIdentity, hpdSubjectKey, id, lotOnlyCondition, period,
  type HpdDependencies, type HpdIdentity, type HpdQuery,
} from "./hpd-common.ts";
import { hpdOrderCategories, hpdOrders } from "./hpd-orders.ts";
import { SourceError } from "./errors.ts";
import { optionalText } from "./socrata.ts";

export const violationClasses = ["C", "B", "A", "unknown", "I"] as const;
export type ViolationClass = (typeof violationClasses)[number];
export type ClassCounts = Record<ViolationClass, number>;

/**
 * Current-status ids of open violations, grouped by what they say about the
 * condition: the HPD data dictionary, plus 47, 49 and 50, which the dictionary
 * lacks and the dataset publishes (checked 2026-12-10).
 */
const openStatusGroups: Record<string, string> = {
  1: "awaiting", 2: "awaiting", 10: "certified", 3: "certified",
  4: "not_accepted", 28: "not_accepted", 8: "false_certification", 21: "not_complied",
  20: "observed_corrected", 22: "no_access", 23: "no_access", 36: "partial_access",
  6: "postponed", 7: "awaiting", 11: "awaiting", 24: "reopened", 27: "informational",
  47: "awaiting", 49: "lead_accepted", 50: "not_accepted",
};

/**
 * HPD open data does not say whether a closed or dismissed violation was repaired,
 * verified or removed administratively. Only the published status and whether the
 * owner had certified a correction are known.
 */
export type ClosedOutcome =
  | "closed_after_certification" | "closed_without_certification" | "dismissed" | "other_status";

export type ViolationGroup = {
  state: "open" | "closed";
  class: ViolationClass;
  category: string;
  description: string | null;
  count: number;
  firstInspected: string | null;
  lastInspected: string | null;
};

export type HpdViolations = {
  identity: HpdIdentity;
  /** Null when no verified HPD record exists: absence of numbers is not zero. */
  totals: null | {
    open: ClassCounts;
    openStatuses: Array<{ status: string; count: number }>;
    closed: ClassCounts;
    closedOutcomes: Record<ClosedOutcome, number>;
    closedByYear: Array<{ year: number; count: number }>;
  };
  groups: ViolationGroup[];
  /** Records of the tax lot that name no building. */
  lotOnly: { open: number; closed: number } | null;
};

const mergedRowLimit = 3_000;

/** The previous three-request shape, for a building whose finest partition exceeds one answer. */
async function loadCoarse(query: HpdQuery, building: BuildingContext, bin: string, inScope: string) {
  const where = `bin='${bin}' AND ${inScope}`;
  const [totalRows, groupRows, lotRows] = await Promise.all([
    query.run("wvxf-dwi5", 2_000, {
      select: "buildingid,class,violationstatus,currentstatusid,certifieddate IS NOT NULL AS certified,"
        + "date_extract_y(currentstatusdate) AS year,count(distinct violationid) AS n",
      where,
      group: "buildingid,class,violationstatus,currentstatusid,certified,year",
    }, row => ({
      buildingId: id(row.buildingid),
      class: violationClass(row.class),
      state: openOrClosed(row.violationstatus),
      statusId: id(row.currentstatusid),
      certified: row.certified === true,
      year: row.year === undefined ? null : count(row.year),
      count: count(row.n),
    })),
    query.run("wvxf-dwi5", 3_000, {
      select: "buildingid,violationstatus,class,ordernumber,count(distinct violationid) AS n,"
        + "min(inspectiondate) AS first,max(inspectiondate) AS last",
      where,
      group: "buildingid,violationstatus,class,ordernumber",
    }, row => ({
      buildingId: id(row.buildingid),
      state: openOrClosed(row.violationstatus),
      class: violationClass(row.class),
      order: optionalText(row.ordernumber, 8),
      count: count(row.n),
      first: date(row.first),
      last: date(row.last),
    })),
    building.baseBbl ? query.run("wvxf-dwi5", 2, {
      select: "violationstatus,count(distinct violationid) AS n",
      where: `${lotOnlyCondition(building.baseBbl, true)} AND ${inScope}`,
      group: "violationstatus",
    }, row => ({ state: openOrClosed(row.violationstatus), count: count(row.n) })) : null,
  ]);
  return { totalRows, groupRows, lotRows };
}

const emptyClasses = (): ClassCounts => ({ A: 0, B: 0, C: 0, I: 0, unknown: 0 });

function violationClass(value: unknown): ViolationClass {
  const text = optionalText(value, 4);
  return text === "A" || text === "B" || text === "C" || text === "I" ? text : "unknown";
}

function openOrClosed(value: unknown): "open" | "closed" {
  if (value === "Open") return "open";
  if (value === "Close") return "closed";
  throw new SourceError("schema");
}

/** Informational notices (class I) are counted apart from violations A, B and C. */
export const violationTotal = (counts: ClassCounts) => counts.A + counts.B + counts.C + counts.unknown;

function describe(order: string | null) {
  const found = order !== null && Object.hasOwn(hpdOrders, order) ? hpdOrders[order] : undefined;
  return {
    category: (found && hpdOrderCategories[found[0]]) || "Not categorized",
    description: found?.[1] ?? null,
  };
}

export function createHpdViolationsAdapter(dependencies: HpdDependencies): BlockAdapter<HpdViolations> {
  return {
    subjectKey: hpdSubjectKey,
    async load(building: BuildingContext, signal: AbortSignal) {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const { from, to } = period((dependencies.now ?? Date.now)());
      const query = createHpdQuery(dependencies, signal);
      // Open violations of any age, closed ones by the day their status last changed.
      const inScope = `(violationstatus='Open' OR (violationstatus='Close' AND currentstatusdate>='${from}T00:00:00'))`;
      const own = `bin='${bin}'`;
      const lotCondition = building.baseBbl ? lotOnlyCondition(building.baseBbl, true) : null;

      // One request: the finest partition, summed locally. A violation has one value of each
      // column, so the partitions do not overlap and the sums are exact. `own` separates the
      // building from the lot-only records.
      const [identity, rows] = await Promise.all([hpdIdentity(query, building, dependencies), query.tryRun("wvxf-dwi5", mergedRowLimit, {
        select: `buildingid,${own} AS own,class,violationstatus,currentstatusid,certifieddate IS NOT NULL AS certified,`
          + "date_extract_y(currentstatusdate) AS year,ordernumber,count(distinct violationid) AS n,"
          + "min(inspectiondate) AS first,max(inspectiondate) AS last",
        where: `(${own}${lotCondition ? ` OR (${lotCondition})` : ""}) AND ${inScope}`,
        group: "buildingid,own,class,violationstatus,currentstatusid,certified,year,ordernumber",
      }, row => ({
        own: row.own === true,
        buildingId: id(row.buildingid),
        class: violationClass(row.class),
        state: openOrClosed(row.violationstatus),
        statusId: id(row.currentstatusid),
        certified: row.certified === true,
        year: row.year === undefined ? null : count(row.year),
        order: optionalText(row.ordernumber, 8),
        count: count(row.n),
        first: date(row.first),
        last: date(row.last),
      }))]);
      const answer = rows ? {
        totalRows: rows.filter(row => row.own),
        groupRows: rows.filter(row => row.own),
        lotRows: lotCondition ? (["open", "closed"] as const).map(state => ({
          state,
          count: rows.filter(row => !row.own && row.state === state).reduce((sum, row) => sum + row.count, 0),
        })) : null,
      } : await loadCoarse(query, building, bin, inScope);
      const { totalRows, groupRows, lotRows } = answer;

      const verified = new Set(identity.buildingIds);
      let excludedRecords = 0;
      const totals = {
        open: emptyClasses(), closed: emptyClasses(),
        closedOutcomes: { closed_after_certification: 0, closed_without_certification: 0, dismissed: 0, other_status: 0 },
      };
      const statuses = new Map<string, number>();
      const years = new Map<number, number>();
      let records = 0;
      for (const row of totalRows) {
        if (!verified.has(row.buildingId)) {
          excludedRecords += row.count;
          continue;
        }
        records += row.count;
        totals[row.state][row.class] += row.count;
        if (row.class === "I") continue;
        if (row.state === "open") {
          const status = openStatusGroups[row.statusId] ?? "unknown";
          statuses.set(status, (statuses.get(status) ?? 0) + row.count);
        } else {
          // 19 is "VIOLATION CLOSED", 9 is "VIOLATION DISMISSED".
          const outcome = row.statusId === "9" ? "dismissed" : row.statusId !== "19" ? "other_status"
            : row.certified ? "closed_after_certification" : "closed_without_certification";
          totals.closedOutcomes[outcome] += row.count;
          if (row.year !== null) years.set(row.year, (years.get(row.year) ?? 0) + row.count);
        }
      }

      const groups = new Map<string, ViolationGroup>();
      for (const row of groupRows) {
        if (!verified.has(row.buildingId)) continue;
        const labels = describe(row.order);
        // Several order numbers can share a description; show them once.
        const key = [row.state, row.class, labels.category, labels.description].join("|");
        const group = groups.get(key);
        if (!group) {
          groups.set(key, {
            state: row.state, class: row.class, ...labels,
            count: row.count, firstInspected: row.first, lastInspected: row.last,
          });
          continue;
        }
        group.count += row.count;
        if (row.first && (!group.firstInspected || row.first < group.firstInspected)) group.firstInspected = row.first;
        if (row.last && (!group.lastInspected || row.last > group.lastInspected)) group.lastInspected = row.last;
      }

      const data: HpdViolations = {
        identity: { ...identity, excludedRecords },
        totals: identity.state === "verified" ? {
          ...totals,
          openStatuses: [...statuses].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count),
          closedByYear: [...years].map(([year, count]) => ({ year, count })).sort((a, b) => b.year - a.year),
        } : null,
        groups: [...groups.values()].sort((a, b) =>
          violationClasses.indexOf(a.class) - violationClasses.indexOf(b.class) || b.count - a.count
          || a.state.localeCompare(b.state) || a.category.localeCompare(b.category)
          || (a.description ?? "").localeCompare(b.description ?? "")),
        lotOnly: lotRows && {
          open: lotRows.find(row => row.state === "open")?.count ?? 0,
          closed: lotRows.find(row => row.state === "closed")?.count ?? 0,
        },
      };
      return {
        kind: "data", data, recordCount: records, complete: query.complete(),
        sourceUpdatedAt: query.sourceUpdatedAt(), from, to,
      };
    },
  };
}
