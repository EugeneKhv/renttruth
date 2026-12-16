import "server-only";
import { Pool } from "pg";
import { getPostgresPool } from "../postgres";
import { safePostgresErrorCode } from "../postgres-error-code";
import { validatePostgresTransport } from "../postgres-tls";
import { createBlockApi } from "./block-api";
import { createCache, createPostgresCacheStore, type CacheStore } from "./cache";
import { readCityDataConfig } from "./config";
import { createContextLoader } from "./context";
import { createGateway } from "./gateway";
import { createBlockRegistry } from "./registry";
import { createBlockService } from "./service";

const log = (event: string, details: Record<string, unknown>) => console.warn(event, details);

function cacheStore(connectionString: string | undefined): CacheStore | undefined {
  if (!connectionString) return undefined;
  try {
    validatePostgresTransport(new URL(connectionString));
  } catch {
    log("City cache store disabled", { code: "DATABASE_URL_INVALID" });
    return undefined;
  }
  const connect = (max: number, timeoutMs: number) => {
    const pool = new Pool({
      connectionString, max,
      connectionTimeoutMillis: 1_000, idleTimeoutMillis: 30_000,
      query_timeout: timeoutMs, statement_timeout: timeoutMs,
    });
    pool.on("error", error => log("City cache pool error", { code: safePostgresErrorCode(error) }));
    return (sql: string, parameters: unknown[]) => pool.query(sql, parameters);
  };
  // Maintenance runs in the background on its own connection.
  return createPostgresCacheStore(connect(3, 2_000), connect(1, 30_000));
}

function create() {
  const config = readCityDataConfig(process.env);
  const gateway = createGateway({ requestsPerMinute: config.requestsPerMinute, requestsPerDay: config.requestsPerDay });
  const blocks = createBlockRegistry({ gateway, appTokens: config.appTokens });
  // Names only, never values.
  if (config.requestsPerMinuteIgnored) log("City data budget variable ignored", { variable: "CITY_DATA_REQUESTS_PER_MINUTE" });
  if (config.ignoredTokenVariables.length) log("City data token variable ignored", { variables: config.ignoredTokenVariables });
  for (const id of blocks.keys()) if (!config.enabledBlocks.has(id)) blocks.delete(id);
  const service = createBlockService({
    blocks,
    loadContext: createContextLoader((sql, parameters) => getPostgresPool().query(sql, parameters)),
    cache: createCache({ store: cacheStore(config.cacheDatabaseUrl), log }),
    cacheAllowed: config.cacheAllowed,
    log,
  });
  return { service, api: createBlockApi({ service, origin: config.origin }) };
}

type CityGlobal = typeof globalThis & { __renttruthCityData?: ReturnType<typeof create> };

function cityData() {
  return (globalThis as CityGlobal).__renttruthCityData ??= create();
}

export function handleBlockRequest(request: Request, params: { bin: string; block: string }) {
  return cityData().api(request, params);
}

export function isBlockEnabled(block: string) {
  return readCityDataConfig(process.env).enabledBlocks.has(block);
}

/** For server rendering: returns what is already cached and never calls a source. */
export function readCachedBlock(bin: string, block: string) {
  return cityData().service.getBlock({ bin, block, mode: "cached" });
}
