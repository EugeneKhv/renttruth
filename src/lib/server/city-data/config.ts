// Environment parsing, separate from the wiring so that it can be tested.
import { datasetReviewCovers, isDatasetReviewBasis } from "./dataset-reviews.ts";
import { hpdAggregateCacheBasis, sourcePolicies } from "./registry.ts";

function list(value: string | undefined) {
  return new Set((value ?? "").split(",").map(item => item.trim()).filter(Boolean));
}

export function readCityDataConfig(environment: Record<string, string | undefined>) {
  const disabled = list(environment.RENTTRUTH_CITY_CACHE_DISABLED_SOURCES);
  const permitted = list(environment.RENTTRUTH_CITY_CACHE_UNVERIFIED_SOURCES);
  const daily = Number(environment.RENTTRUTH_CITY_DAILY_REQUESTS);
  let origin: string | null = null;
  try {
    origin = environment.BETTER_AUTH_URL ? new URL(environment.BETTER_AUTH_URL).origin : null;
  } catch {
    origin = null;
  }
  return {
    /** No block is served unless it is listed here. */
    enabledBlocks: list(environment.RENTTRUTH_CITY_BLOCKS),
    appToken: environment.RENTTRUTH_SOCRATA_APP_TOKEN?.trim() || undefined,
    cacheDatabaseUrl: environment.RENTTRUTH_CITY_CACHE_DATABASE_URL?.trim() || undefined,
    requestsPerDay: Number.isSafeInteger(daily) && daily > 0 ? daily : 20_000,
    origin,
    /** `basis`: an owner decision that covers one kind of block of the source, not the whole source. */
    cacheAllowed(sourceId: string, basis?: string) {
      const policy = sourcePolicies[sourceId];
      if (!policy || disabled.has(sourceId)) return false;
      // Caching is decided per dataset: a block that names its datasets needs every one of them reviewed, even when the
      // operator has permitted the portal (RENTTRUTH_CITY_CACHE_UNVERIFIED_SOURCES).
      if (isDatasetReviewBasis(basis) && !datasetReviewCovers(sourceId, basis!)) return false;
      return policy.cache === "confirmed" || permitted.has(sourceId)
        || (sourceId === "nyc-open-data" && basis === hpdAggregateCacheBasis);
    },
  };
}
