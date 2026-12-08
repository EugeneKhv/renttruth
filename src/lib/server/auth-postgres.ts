import "server-only";

import { Pool } from "pg";
import { safePostgresErrorCode } from "./postgres-error-code.ts";
import { validatePostgresTransport } from "./postgres-tls.ts";

export const authSchema = "rt_auth";

export function createAuthPostgresPool(max = 5) {
  const connectionString = process.env.RENTTRUTH_AUTH_DATABASE_URL?.trim();
  let valid = false;
  if (connectionString) {
    try {
      const url = new URL(connectionString);
      valid = ["postgres:", "postgresql:"].includes(url.protocol) &&
        Boolean(url.hostname && url.username && url.password && url.pathname.length > 1) &&
        !url.searchParams.has("options") &&
        [...url.searchParams.keys()].every(key => key === "sslmode") &&
        (!url.searchParams.has("sslmode") ||
          ["disable", "verify-full"].includes(url.searchParams.get("sslmode") ?? ""));
    } catch {
      // Report only the variable name, never the connection string.
    }
  }
  if (!connectionString || !valid) {
    throw new Error("RENTTRUTH_AUTH_DATABASE_URL must be a PostgreSQL URL for the auth login");
  }
  validatePostgresTransport(new URL(connectionString));

  const pool = new Pool({
    connectionString,
    options: `-c search_path=${authSchema}`,
    max,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
    query_timeout: 5_000,
    statement_timeout: 5_000,
  });
  pool.on("error", error => {
    console.error("Unexpected idle auth PostgreSQL client error", { code: safePostgresErrorCode(error) });
  });
  return pool;
}

let authPool: Pool | undefined;
let authLockPool: Pool | undefined;

export function getAuthPostgresPool() {
  return authPool ??= createAuthPostgresPool();
}

// Holding a transaction lock must leave the adapter's own pool available.
export function getAuthLockPool() {
  return authLockPool ??= createAuthPostgresPool(3);
}
