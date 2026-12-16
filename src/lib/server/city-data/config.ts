// Environment parsing, separate from the wiring so that it can be tested.
import { datasetReviewCovers, isDatasetReviewBasis } from "./dataset-reviews.ts";
import { hpdAggregateCacheBasis, sourcePolicies } from "./registry.ts";
import type { SocrataHost, SocrataTokens } from "./socrata.ts";

function list(value: string | undefined) {
  return new Set((value ?? "").split(",").map(item => item.trim()).filter(Boolean));
}

/** Server-only variables, one per portal. The old single RENTTRUTH_SOCRATA_APP_TOKEN is no longer read. */
export const tokenVariables = {
  "data.cityofnewyork.us": "SOCRATA_NYC_APP_TOKEN",
  "data.ny.gov": "SOCRATA_OPEN_NY_APP_TOKEN",
  "health.data.ny.gov": "SOCRATA_HEALTH_NY_APP_TOKEN",
} as const;
const plausibleToken = /^[A-Za-z0-9]{10,64}$/;

function portalTokens(environment: Record<string, string | undefined>): SocrataTokens {
  const tokens: SocrataTokens = {};
  for (const [host, name] of Object.entries(tokenVariables) as Array<[SocrataHost, string]>) {
    const value = environment[name]?.trim();
    if (value && plausibleToken.test(value)) tokens[host] = value;
  }
  return tokens;
}

function ignoredTokenVariables(environment: Record<string, string | undefined>) {
  const ignored: string[] = Object.values(tokenVariables).filter(name => {
    const value = environment[name]?.trim();
    return value !== undefined && value !== "" && !plausibleToken.test(value);
  });
  if (environment.RENTTRUTH_SOCRATA_APP_TOKEN?.trim()) ignored.push("RENTTRUTH_SOCRATA_APP_TOKEN");
  return ignored;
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
    /** Per portal; a value that is not a plausible token is ignored (the portal then works without one). */
    appTokens: portalTokens(environment),
    /** Names of portals whose variable is set but unusable, and whether the retired single variable is still set. Never the values. */
    ignoredTokenVariables: ignoredTokenVariables(environment),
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
