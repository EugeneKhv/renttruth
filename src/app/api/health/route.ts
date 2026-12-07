import { getPostgresPool } from "@/lib/server/postgres";
import { postgresHealthResponse } from "@/lib/server/postgres-health";

export const runtime = "nodejs";

export async function GET() {
  return postgresHealthResponse(async () => {
    await getPostgresPool().query("SELECT 1");
  });
}