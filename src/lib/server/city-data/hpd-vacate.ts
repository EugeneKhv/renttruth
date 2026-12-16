// HPD Order to Repair/Vacate (tb8q-a3ar). HPD publishes no "in force" flag: an order without a
// rescind date may be old and stale, so it is shown as "no rescind date published", never as current.
import { bblId, binId } from "../../nyc-search.ts";
import type { BlockAdapter, BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import { createHpdQuery, date, hpdSubjectKey, period, type HpdDependencies } from "./hpd-common.ts";
import { knownBbls, label, onKnownLot } from "./records-common.ts";
import { optionalCount, optionalText } from "./socrata.ts";

export type VacateOrder = {
  scope: "entire_building" | "partial" | "other";
  reason: string;
  effective: string | null;
  rescinded: string | null;
  units: number | null;
};

export type HpdVacateOrders = {
  /** No rescind date is published. This does not prove the order is in force. */
  withoutRescindDate: VacateOrder[];
  /** Rescinded within the period. */
  rescinded: VacateOrder[];
  excludedRecords: number;
};

const maxOrders = 60;

export function createHpdVacateAdapter(dependencies: HpdDependencies): BlockAdapter<HpdVacateOrders> {
  return {
    subjectKey: hpdSubjectKey,
    async load(building: BuildingContext, signal: AbortSignal) {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const { from, to } = period((dependencies.now ?? Date.now)());
      const query = createHpdQuery(dependencies, signal);
      const known = knownBbls(building);
      const rows = await query.run("tb8q-a3ar", maxOrders, {
        select: "vacate_order_number,vacate_type,primary_vacate_reason,vacate_effective_date,"
          + "actual_rescind_date,number_of_vacated_units,bbl",
        where: `bin=${bin} AND (actual_rescind_date IS NULL OR actual_rescind_date>='${from}T00:00:00')`,
        order: "vacate_effective_date DESC",
      }, row => {
        const type = optionalText(row.vacate_type, 30);
        const number = optionalText(row.vacate_order_number, 12);
        if (number === null || !/^\d+$/.test(number)) throw new SourceError("schema");
        return {
          number,
          lot: bblId(typeof row.bbl === "string" ? row.bbl : null),
          order: {
            scope: type === "Entire Building" ? "entire_building" as const : type === "Partial" ? "partial" as const : "other" as const,
            reason: label(row.primary_vacate_reason), effective: date(row.vacate_effective_date),
            rescinded: date(row.actual_rescind_date), units: optionalCount(row.number_of_vacated_units),
          } satisfies VacateOrder,
        };
      });
      const seen = new Set<string>();
      const data: HpdVacateOrders = { withoutRescindDate: [], rescinded: [], excludedRecords: 0 };
      for (const { number, lot, order } of rows) {
        if (seen.has(number)) continue;
        seen.add(number);
        if (!onKnownLot(known, lot)) {
          data.excludedRecords += 1;
          continue;
        }
        (order.rescinded ? data.rescinded : data.withoutRescindDate).push(order);
      }
      return {
        kind: "data", data, recordCount: data.withoutRescindDate.length + data.rescinded.length,
        complete: query.complete(), sourceUpdatedAt: query.sourceUpdatedAt(), from, to,
      };
    },
  };
}
