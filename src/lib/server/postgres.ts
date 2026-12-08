import "server-only";
import { Pool } from "pg";
import { safePostgresErrorCode } from "./postgres-error-code";
import { validatePostgresTransport } from "./postgres-tls";

const poolOptions = {
  max: 5,
  connectionTimeoutMillis: 3_000,
  idleTimeoutMillis: 30_000,
  query_timeout: 5_000,
  statement_timeout: 5_000,
};

type PostgresGlobal = typeof globalThis & {
  __renttruthPostgresPool?: Pool;
};

export class PostgresConfigurationError extends Error {
  readonly code: "DATABASE_URL_MISSING" | "DATABASE_URL_INVALID";

  constructor(code: "DATABASE_URL_MISSING" | "DATABASE_URL_INVALID") {
    super(code === "DATABASE_URL_MISSING" ? "DATABASE_URL is required" : "DATABASE_URL must be a PostgreSQL URL");
    this.name = "PostgresConfigurationError";
    this.code = code;
  }
}

function getConnectionString() {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new PostgresConfigurationError("DATABASE_URL_MISSING");

  try {
    const url = new URL(connectionString);
    const { protocol } = url;
    if (protocol !== "postgres:" && protocol !== "postgresql:") {
      throw new PostgresConfigurationError("DATABASE_URL_INVALID");
    }
    validatePostgresTransport(url);
  } catch (error) {
    if (error instanceof PostgresConfigurationError) throw error;
    throw new PostgresConfigurationError("DATABASE_URL_INVALID");
  }

  return connectionString;
}

export function getPostgresPool() {
  const global = globalThis as PostgresGlobal;
  if (global.__renttruthPostgresPool) return global.__renttruthPostgresPool;

  const pool = new Pool({
    connectionString: getConnectionString(),
    ...poolOptions,
  });
  pool.on("error", (error: Error) => {
    console.error("Unexpected idle PostgreSQL client error", { code: safePostgresErrorCode(error) });
  });
  global.__renttruthPostgresPool = pool;
  return pool;
}
