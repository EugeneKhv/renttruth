// Shared by the HPD blocks: identifier verification and strict parsing of aggregates.
// Only codes, counts and dates leave these parsers; source text never does.
import { bblId, binId } from "../../nyc-search.ts";
import type { BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import { hpdBuildingsDataset, registerQuery, registerRows, registerSharing } from "./hpd-register.ts";
import { optionalText, querySocrata, type SocrataQuery, type SocrataTokens } from "./socrata.ts";

export type HpdDependencies = { gateway: Gateway; appTokens?: SocrataTokens; now?: () => number };

/**
 * verified: HPD has a building record for this BIN on the catalog tax lot.
 * conflict: HPD records for this BIN are on a different tax lot.
 * no_hpd_record: HPD lists no building for this BIN.
 */
export type HpdIdentity = {
  state: "verified" | "conflict" | "no_hpd_record";
  buildingIds: string[];
  /** Records under this BIN that carry an unverified HPD Building ID; not counted. */
  excludedRecords: number;
};

export function createHpdQuery(dependencies: HpdDependencies, signal: AbortSignal) {
  const updates: Array<string | null> = [];
  let complete = true;
  return {
    async run<Item>(
      dataset: string,
      maxRows: number,
      query: SocrataQuery,
      parseRow: (row: Record<string, unknown>) => Item,
      /** False for the building register: its monthly date says nothing about the records shown. */
      dated = true,
      sharing: { urlRows?: number; shareMs?: number } = {},
    ): Promise<Item[]> {
      const result = await querySocrata({
        sourceId: "nyc-open-data", host: "data.cityofnewyork.us", dataset, maxRows, query, parseRow, ...sharing,
      }, dependencies, signal);
      complete &&= result.complete;
      if (dated) updates.push(result.sourceUpdatedAt);
      return result.items;
    },
    /** Like run, but null when the answer does not fit: the caller then asks in a coarser way. */
    async tryRun<Item>(
      dataset: string, maxRows: number, query: SocrataQuery, parseRow: (row: Record<string, unknown>) => Item,
    ): Promise<Item[] | null> {
      try {
        const result = await querySocrata({
          sourceId: "nyc-open-data", host: "data.cityofnewyork.us", dataset, maxRows, query, parseRow,
        }, dependencies, signal);
        if (!result.complete) return null;
        updates.push(result.sourceUpdatedAt);
        return result.items;
      } catch (error) {
        if (error instanceof SourceError && error.kind === "too_large") return null;
        throw error;
      }
    },
    /** Folds in the completeness of an answer obtained elsewhere (the shared identity lookup). */
    note(answerComplete: boolean) {
      complete &&= answerComplete;
    },
    complete: () => complete,
    /** The oldest of the update times: nothing is claimed to be newer than it is. */
    sourceUpdatedAt: () => updates.every(Boolean) ? (updates as string[]).sort()[0] ?? null : null,
  };
}

export type HpdQuery = ReturnType<typeof createHpdQuery>;

export function hpdSubjectKey(building: BuildingContext): string | null {
  const bin = binId(building.bin);
  return bin ? `${bin}:${building.baseBbl ?? ""}:${building.mapPlutoBbl ?? ""}` : null;
}

export function count(value: unknown): number {
  if (typeof value !== "string" || !/^\d{1,9}$/.test(value)) throw new SourceError("schema");
  return Number(value);
}

export function id(value: unknown): string {
  const text = optionalText(value, 12);
  if (text !== null && !/^\d+$/.test(text)) throw new SourceError("schema");
  return text ?? "";
}

export function date(value: unknown): string | null {
  const text = optionalText(value, 30);
  if (text === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) throw new SourceError("schema");
  return text.slice(0, 10);
}

/** The five-year statistics window, in whole days. */
export function period(now: number) {
  const to = new Date(now).toISOString().slice(0, 10);
  const from = new Date(now);
  from.setUTCFullYear(from.getUTCFullYear() - 5);
  return { from: from.toISOString().slice(0, 10), to };
}

type Identity = Omit<HpdIdentity, "excludedRecords">;
type IdentityAnswer = { identity: Identity; complete: boolean };

const identityTtlMs = 10 * 60_000;
// Both HPD blocks need the same register lookup. One answer is shared between them for a short
// time, keyed by the verified identifiers, so a building view asks the register once.
const identityMemos = new WeakMap<object, Map<string, { expires: number; promise: Promise<IdentityAnswer> }>>();

/** HPD building ids for the BIN whose borough, block and lot agree with the catalog. */
export function hpdIdentity(query: HpdQuery, building: BuildingContext, dependencies: HpdDependencies): Promise<Identity> {
  const now = (dependencies.now ?? Date.now)();
  let memo = identityMemos.get(dependencies.gateway);
  if (!memo) identityMemos.set(dependencies.gateway, memo = new Map());
  const key = hpdSubjectKey(building) ?? building.bin;
  let entry = memo.get(key);
  if (!entry || entry.expires <= now) {
    if (memo.size >= 500) memo.clear();
    // The lookup has its own deadline: one caller leaving must not fail the other.
    const own = createHpdQuery(dependencies, AbortSignal.timeout(9_000));
    const promise = lookupIdentity(own, building).then(identity => ({ identity, complete: own.complete() }));
    const created = entry = { expires: now + identityTtlMs, promise };
    memo.set(key, created);
    promise.catch(() => { if (memo.get(key) === created) memo.delete(key); }); // failures are never kept
  }
  return entry.promise.then(({ identity, complete }) => {
    query.note(complete);
    return identity;
  });
}

async function lookupIdentity(query: HpdQuery, building: BuildingContext): Promise<Identity> {
  const records = await query.run(hpdBuildingsDataset, registerRows, registerQuery(binId(building.bin)!), row => {
    if (id(row.bin) !== building.bin) throw new SourceError("schema");
    const boro = id(row.boroid);
    const block = id(row.block);
    const lot = id(row.lot);
    return { buildingId: id(row.buildingid), bbl: bblId(boro + block.padStart(5, "0") + lot.padStart(4, "0")) };
  }, false, registerSharing);
  const known = new Set([building.baseBbl, building.mapPlutoBbl].filter(Boolean));
  const buildingIds = [...new Set(records
    .filter(record => record.buildingId && (!known.size || (record.bbl !== null && known.has(record.bbl))))
    .map(record => record.buildingId))];
  return {
    state: buildingIds.length ? "verified" : records.length ? "conflict" : "no_hpd_record",
    buildingIds,
  };
}

/** Records of the tax lot that name no building. Real BINs of other buildings are never included. */
export function lotOnlyCondition(baseBbl: string, textColumns: boolean) {
  const quote = textColumns ? "'" : "";
  const placeholders = [1, 2, 3, 4, 5].map(boro => `${quote}${boro}000000${quote}`).join(",");
  return `bbl=${quote}${baseBbl}${quote} AND (bin IS NULL OR bin in(${placeholders}))`;
}
