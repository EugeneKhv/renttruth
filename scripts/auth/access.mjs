import { Client } from "pg";
import { validatePostgresTransport } from "../../src/lib/server/postgres-tls.ts";

const [operation, email, role, ...extra] = process.argv.slice(2);
const operations = ["bootstrap-admin", "set-role", "block", "unblock", "recover-staff"];
const validRole = operation === "set-role" ? ["user", "moderator", "admin"].includes(role) : role === undefined;

if (!operations.includes(operation) || !email || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email) ||
    !validRole || extra.length || !process.env.RENTTRUTH_ACCESS_OPERATOR_DATABASE_URL) {
  console.error("Usage: npm run auth:access -- <bootstrap-admin|set-role|block|unblock|recover-staff> <email> [user|moderator|admin]");
  console.error("Set RENTTRUTH_ACCESS_OPERATOR_DATABASE_URL for a dedicated operator login.");
  process.exitCode = 2;
} else {
  const client = new Client({
    connectionString: process.env.RENTTRUTH_ACCESS_OPERATOR_DATABASE_URL,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  });
  try {
    validatePostgresTransport(new URL(process.env.RENTTRUTH_ACCESS_OPERATOR_DATABASE_URL));
    await client.connect();
    await client.query("SELECT rt_access.operator_change($1, $2, $3)", [operation, email, role ?? null]);
    console.log("Access operation completed.");
  } catch (error) {
    console.error(error.code === "RT001" ? "The last active administrator must be retained."
      : error.code === "22023" ? "Access operation rejected. Check the documented prerequisites."
      : "Access operation failed. Check the operator connection and permissions.");
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
