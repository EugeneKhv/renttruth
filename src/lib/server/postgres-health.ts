import { safePostgresErrorCode } from "./postgres-error-code.ts";

export async function postgresHealthResponse(checkConnection: () => Promise<unknown>) {
  const headers = { "Cache-Control": "no-store" };

  try {
    await checkConnection();
    return Response.json({ connected: true }, { headers });
  } catch (error) {
    console.error("PostgreSQL health check failed", { code: safePostgresErrorCode(error) });
    return Response.json({ connected: false }, { status: 503, headers });
  }
}
