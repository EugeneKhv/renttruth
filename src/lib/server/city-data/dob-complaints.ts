// DOB complaints received (eabe-havv). Dates are text (MM/DD/YYYY), so the period is cut at whole months.
import { binId } from "../../nyc-search.ts";
import type { BlockAdapter, BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import { count, createHpdQuery, hpdSubjectKey, period, type HpdDependencies } from "./hpd-common.ts";
import { year } from "./records-common.ts";

export type DobComplaints = {
  /** Complaints DOB still lists as active, whatever their age, by the year they were entered. */
  active: Array<{ year: number; count: number }>;
  /** Other complaints (closed) within the period, by year entered. */
  closed: Array<{ year: number; count: number }>;
};

/** First day of the month on or after the date: the period of this dataset starts there. */
export function monthStart(isoDate: string) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const next = d === 1 ? new Date(Date.UTC(y, m - 1, 1)) : new Date(Date.UTC(y, m, 1));
  return next.toISOString().slice(0, 10);
}

export function createDobComplaintsAdapter(dependencies: HpdDependencies): BlockAdapter<DobComplaints> {
  return {
    subjectKey: hpdSubjectKey,
    async load(building: BuildingContext, signal: AbortSignal) {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const { from: rawFrom, to } = period((dependencies.now ?? Date.now)());
      const from = monthStart(rawFrom);
      const query = createHpdQuery(dependencies, signal);
      const rows = await query.run("eabe-havv", 400, {
        select: "status,substring(date_entered,7,4) AS year,substring(date_entered,1,2) AS month,"
          + "count(distinct complaint_number) AS n",
        where: `bin='${bin}' AND (status='ACTIVE' OR substring(date_entered,7,4)>='${from.slice(0, 4)}')`,
        group: "status,year,month",
      }, row => {
        if (row.status !== "ACTIVE" && row.status !== "CLOSED") throw new SourceError("schema");
        if (typeof row.month !== "string" || !/^(?:0[1-9]|1[0-2])$/.test(row.month)) throw new SourceError("schema");
        return { active: row.status === "ACTIVE", year: year(row.year), month: row.month, count: count(row.n) };
      });
      const active = new Map<number, number>();
      const closed = new Map<number, number>();
      for (const row of rows) {
        const target = row.active ? active : closed;
        if (!row.active && `${row.year}-${row.month}-01` < from) continue;
        target.set(row.year, (target.get(row.year) ?? 0) + row.count);
      }
      const list = (map: Map<number, number>) => [...map].map(([y, count]) => ({ year: y, count })).sort((a, b) => b.year - a.year);
      const data = { active: list(active), closed: list(closed) };
      const records = [...active.values(), ...closed.values()].reduce((sum, value) => sum + value, 0);
      return {
        kind: "data", data, recordCount: records, complete: query.complete(),
        sourceUpdatedAt: query.sourceUpdatedAt(), from, to,
      };
    },
  };
}
