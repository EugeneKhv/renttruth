// Public contract of a building information block. Adapters (external API today,
// local PostgreSQL/PostGIS later) must not change these shapes.

export type BlockStatus =
  | "ok"             // data received, coverage complete
  | "empty"          // source answered and covers the subject: no records
  | "partial"        // data received but known to be incomplete
  | "stale"          // expired cached data, see coverage.reason
  | "unavailable"    // no data could be provided, see coverage.reason
  | "not_applicable"; // the source cannot cover this building

export type BlockScope = "building" | "lot" | "neighborhood";

export type NotApplicableReason = "no_identifier" | "no_coordinates" | "outside_coverage";

export type UnavailableReason =
  | "not_loaded"    // cached-only read and nothing cached
  | "source_error"  // source failed, timed out or changed its schema
  | "busy"          // local queue is full
  | "limited";      // request budget or crawl limit reached

export type CoverageReason = NotApplicableReason | UnavailableReason | "truncated" | "expired";

export type BlockCoverage = {
  state: "complete" | "partial" | "none" | "unknown";
  reason: CoverageReason | null;
  from: string | null;
  to: string | null;
  recordCount: number | null;
};

export type BlockSource = {
  id: string;
  publisher: string;
  datasets: ReadonlyArray<{ id: string; label: string; url: string }>;
  /** How the data was reduced before it reached us; shown with the data. */
  aggregation?: string;
};

export type BlockEnvelope<Data = unknown> = {
  bin: string;
  block: string;
  version: number;
  status: BlockStatus;
  scope: BlockScope;
  source: BlockSource;
  sourceUpdatedAt: string | null;
  retrievedAt: string | null;
  coverage: BlockCoverage;
  data: Data | null;
};

/** Everything an adapter may know about a building. Comes only from the catalog. */
export type BuildingContext = {
  bin: string;
  baseBbl: string | null;
  mapPlutoBbl: string | null;
  coordinates: { latitude: number; longitude: number } | null;
  address: string | null;
};

export type AdapterResult<Data = unknown> =
  | {
    kind: "data";
    data: Data;
    recordCount: number;
    complete: boolean;
    sourceUpdatedAt: string | null;
    from: string | null;
    to: string | null;
  }
  | { kind: "not_applicable"; reason: NotApplicableReason };

export interface BlockAdapter<Data = unknown> {
  /** Identifier the data is attached to (BIN, BBL, point). Null: not applicable. */
  subjectKey(building: BuildingContext): string | null;
  load(building: BuildingContext, signal: AbortSignal): Promise<AdapterResult<Data>>;
}

export type BlockDefinition<Data = unknown> = {
  id: string;
  /** Bump when the data shape or the query changes: it is part of the cache key. */
  version: number;
  scope: BlockScope;
  source: BlockSource;
  adapter: BlockAdapter<Data>;
  freshMs: number;
  staleMs: number;
  /** Decision (docs/CITY_DATA_ARCHITECTURE.md) that allows caching this block although its source is not "confirmed". */
  cacheBasis?: string;
};
