// NYPD complaint statistics for the neighbourhood of a building (block "nypd-neighborhood-crime").
// Sources: NYPD Complaint Data Historic (qgea-i56i) and Current Year To Date (5uac-w243).
//
// Design rules, each one is covered by a test:
// - The radius and the period are fixed here. No client input reaches a query; the centre is the
//   catalog's verified building coordinate, which is never part of the answer.
// - Only aggregates leave this file: a count per category. No totals, no incident coordinates,
//   no complaint numbers, times, descriptions or demographics.
// - Counts are published only as ranges of ten (0-9, 10-19, ...). The exact number never leaves this
//   function: it is not in the answer, the API, the page, the client state or a chart.
// - Complaints are never attributed to a building: they happen "near" it, midblock and approximately.
import type { AdapterResult, BlockAdapter, BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import { count, date, hpdSubjectKey, createHpdQuery, type HpdDependencies } from "./hpd-common.ts";
import { optionalText, querySocrata } from "./socrata.ts";

export const crimeRadiusMeters = 500;
export const rangeWidth = 10;
export const crimeHistoricDataset = "qgea-i56i";
export const crimeCurrentDataset = "5uac-w243";

/** Official NYPD key codes (KY_CD) per category; code and description were checked in both datasets. */
export const crimeCategories = [
  { id: "assault", keyCodes: ["106", "344"] },   // 106 FELONY ASSAULT, 344 ASSAULT 3 & RELATED OFFENSES
  { id: "robbery", keyCodes: ["105"] },          // 105 ROBBERY
  { id: "burglary", keyCodes: ["107"] },         // 107 BURGLARY
  { id: "larceny", keyCodes: ["109", "341"] },   // 109 GRAND LARCENY, 341 PETIT LARCENY
  { id: "motor_vehicle_theft", keyCodes: ["110"] }, // 110 GRAND LARCENY OF MOTOR VEHICLE
] as const;

export type CrimeCategoryId = (typeof crimeCategories)[number]["id"];

/** The published form of a count: from 0, 10, 20 ... to the number before the next step. Zero is not told apart. */
export type CrimeRange = { from: number; to: number };

export type CrimeCategoryCount = {
  category: CrimeCategoryId;
  range: CrimeRange;
};

export type NypdNeighborhoodCrime = {
  radiusMeters: typeof crimeRadiusMeters;
  /** Whole calendar months by report date, both days included; `months` is the actual length. */
  period: { from: string; to: string; months: number };
  /** Always the five categories, in a fixed order. No total is published. */
  categories: CrimeCategoryCount[];
};

const keyCodes = crimeCategories.flatMap(category => category.keyCodes);
const categoryOfKey = new Map<string, CrimeCategoryId>(
  crimeCategories.flatMap(category => category.keyCodes.map(code => [code, category.id] as const)));

// New York City, with a margin. A coordinate outside is a catalog error, not a place to count around.
const bounds = { south: 40.4, north: 41.0, west: -74.35, east: -73.6 };

const dayMs = 86_400_000;
const coverageTtlMs = 6 * 3_600_000;
// The date filter keeps the maximum of the 10-million-row table cheap; the data end is always recent.
const historicLookbackDays = 1_100;

/**
 * Confirmed bounds of the published periods. Historic: "from 2006 to the end of last year", so only a
 * whole calendar year counts as published. Current: "all complete quarters so far this year", so only
 * a whole quarter counts. Records of a later date prove nothing about the completeness of that date.
 */
export type Coverage = { historicEnd: string; current: { start: string; end: string } | null };

const coverageMemos = new WeakMap<object, { expires: number; promise: Promise<Coverage> }>();

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const parseDay = (value: string) => Date.parse(`${value}T00:00:00Z`);

/** Latest day, up to and including `day`, that closes a year (Historic) or a quarter (Current). */
export function lastClosedPeriodEnd(day: string, quarters: boolean): string {
  const year = +day.slice(0, 4);
  const ends = (quarters ? [`${year - 1}-12-31`, `${year}-03-31`, `${year}-06-30`, `${year}-09-30`, `${year}-12-31`]
    : [`${year - 1}-12-31`, `${year}-12-31`]);
  return ends.filter(end => end <= day).at(-1)!;
}

/** Last day of the month that contains `day`. */
function monthEnd(day: string) {
  const start = new Date(parseDay(day));
  return iso(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
}

/**
 * The 12 whole calendar months that the published data cover without a gap, by report date.
 * `contiguousEnd` is the last day for which Historic, then Current, follow each other.
 */
export function crimePeriod(contiguousEnd: string): { from: string; to: string; months: 12 } {
  // A month counts only when its last day is covered.
  const end = monthEnd(contiguousEnd) === contiguousEnd
    ? contiguousEnd
    : iso(Date.UTC(+contiguousEnd.slice(0, 4), +contiguousEnd.slice(5, 7) - 1, 0));
  const from = new Date(Date.UTC(+end.slice(0, 4), +end.slice(5, 7) - 12, 1));
  return { from: iso(from.getTime()), to: end, months: 12 };
}

/**
 * Splits the period between the datasets by date. Historic is read wherever it is published (up to its
 * confirmed end), Current only for the days after that. Every day is read from exactly one dataset, so a
 * complaint that is in both during an update of the sources is never counted twice.
 */
export function crimeParts(period: { from: string; to: string }, coverage: Coverage) {
  const after = iso(parseDay(period.to) + dayMs); // exclusive end
  const afterHistoric = iso(parseDay(coverage.historicEnd) + dayMs);
  const historicTo = afterHistoric < after ? afterHistoric : after;
  const currentFrom = [period.from, afterHistoric, coverage.current?.start ?? after].reduce((a, b) => (a > b ? a : b));
  return {
    historic: period.from < historicTo ? { from: period.from, before: historicTo } : null,
    current: coverage.current && currentFrom < after ? { from: currentFrom, before: after } : null,
  };
}

/** The last day covered with no gap between the two datasets, or null when nothing is. */
export function contiguousEnd(coverage: Coverage): string {
  // Current starts right after Historic (or inside it): the end is Current's end; else Historic's.
  const { current } = coverage;
  const next = iso(parseDay(coverage.historicEnd) + dayMs);
  return current && current.start <= next && current.end >= coverage.historicEnd ? current.end : coverage.historicEnd;
}

function readCoverage(dependencies: HpdDependencies, now: number): Promise<Coverage> {
  let entry = coverageMemos.get(dependencies.gateway);
  if (entry && entry.expires > now) return entry.promise;
  // Its own deadline: one caller leaving must not fail the other callers waiting for the same answer.
  const signal = AbortSignal.timeout(9_000);
  const ask = <Item>(dataset: string, select: string, where: string | null, parse: (row: Record<string, unknown>) => Item) =>
    querySocrata({
      sourceId: "nyc-open-data", host: "data.cityofnewyork.us", dataset, maxRows: 1,
      query: { select, where: where ?? "rpt_dt IS NOT NULL", order: null }, parseRow: parse,
    }, dependencies, signal).then(result => {
      if (!result.complete || result.items.length !== 1) throw new SourceError("schema");
      return result.items[0];
    });
  const since = iso(now - historicLookbackDays * dayMs);
  const promise = Promise.all([
    ask(crimeHistoricDataset, "max(rpt_dt) AS last", `rpt_dt>='${since}'`, row => requiredDate(row.last)),
    ask(crimeCurrentDataset, "min(rpt_dt) AS first,max(rpt_dt) AS last", null,
      // An empty table (the year has just turned) has no minimum and no maximum.
      row => ({ first: date(row.first), last: date(row.last) })),
  ]).then(([historicLast, observed]): Coverage => {
    if ((observed.first === null) !== (observed.last === null) || (observed.first && observed.last && observed.first > observed.last)) {
      throw new SourceError("schema");
    }
    const end = observed.last ? lastClosedPeriodEnd(observed.last, true) : null;
    return {
      historicEnd: lastClosedPeriodEnd(historicLast, false),
      current: observed.first && end && end >= observed.first ? { start: observed.first, end } : null,
    };
  });
  const created = entry = { expires: now + coverageTtlMs, promise };
  coverageMemos.set(dependencies.gateway, created);
  promise.catch(() => { if (coverageMemos.get(dependencies.gateway) === created) coverageMemos.delete(dependencies.gateway); });
  return entry.promise;
}

function requiredDate(value: unknown) {
  const parsed = date(value);
  if (!parsed) throw new SourceError("schema");
  return parsed;
}

export function crimeSubjectKey(building: BuildingContext): string | null {
  // Without coordinates the adapter itself answers "no_coordinates", the precise reason.
  return hpdSubjectKey(building);
}

function validCoordinates(building: BuildingContext) {
  const point = building.coordinates;
  return point !== null && Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
    && point.latitude > bounds.south && point.latitude < bounds.north
    && point.longitude > bounds.west && point.longitude < bounds.east;
}

/** Complaints per KY_CD within the radius. Both datasets expose the point as `lat_lon`. */
function countQuery(point: { latitude: number; longitude: number }, part: { from: string; before: string }) {
  // Numbers only, fixed precision: nothing from a request is spliced into the query.
  const circle = `within_circle(lat_lon,${point.latitude.toFixed(6)},${point.longitude.toFixed(6)},${crimeRadiusMeters})`;
  const inList = keyCodes.map(code => `'${code}'`).join(",");
  return {
    select: "ky_cd,count(distinct cmplnt_num) AS n",
    where: `${circle} AND rpt_dt>='${part.from}' AND rpt_dt<'${part.before}' AND ky_cd in(${inList})`,
    group: "ky_cd",
    order: "ky_cd",
  };
}

/** The only form in which a count is published. */
export function rangeOf(value: number): CrimeRange {
  const from = Math.floor(value / rangeWidth) * rangeWidth;
  return { from, to: from + rangeWidth - 1 };
}

export function createNypdCrimeAdapter(dependencies: HpdDependencies): BlockAdapter<NypdNeighborhoodCrime> {
  return {
    subjectKey: crimeSubjectKey,
    async load(building, signal): Promise<AdapterResult<NypdNeighborhoodCrime>> {
      if (!validCoordinates(building)) return { kind: "not_applicable", reason: "no_coordinates" };
      const point = building.coordinates!;
      const now = (dependencies.now ?? Date.now)();
      const coverage = await readCoverage(dependencies, now);
      const period = crimePeriod(contiguousEnd(coverage));
      const parts = crimeParts(period, coverage);
      const query = createHpdQuery(dependencies, signal);
      const parse = (row: Record<string, unknown>) => {
        const code = optionalText(row.ky_cd, 3);
        const category = code ? categoryOfKey.get(code) : undefined;
        if (!category) throw new SourceError("schema");
        return { category, n: count(row.n) };
      };
      // At most one request per dataset; the parts are disjoint by report date.
      const answers = await Promise.all([
        parts.historic ? query.run(crimeHistoricDataset, keyCodes.length, countQuery(point, parts.historic), parse) : [],
        parts.current ? query.run(crimeCurrentDataset, keyCodes.length, countQuery(point, parts.current), parse) : [],
      ]);
      const totals = new Map<CrimeCategoryId, number>();
      for (const item of answers.flat()) totals.set(item.category, (totals.get(item.category) ?? 0) + item.n);
      const categories = crimeCategories.map(({ id }): CrimeCategoryCount => ({ category: id, range: rangeOf(totals.get(id) ?? 0) }));
      return {
        kind: "data",
        data: { radiusMeters: crimeRadiusMeters, period, categories },
        // Always the number of published categories: it must not tell zero from a small count.
        recordCount: categories.length,
        complete: query.complete(),
        sourceUpdatedAt: query.sourceUpdatedAt(),
        from: period.from,
        to: period.to,
      };
    },
  };
}
