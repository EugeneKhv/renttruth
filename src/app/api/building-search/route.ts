import { searchBuildingCatalog } from "@/lib/server/building-catalog-search";
import type { CatalogSearchResult } from "@/lib/server/catalog-search-core";

let activeSearches = 0;
const allowedFields = new Set(["address", "borough", "zip"]);

export const runtime = "nodejs";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  const body: unknown = await request.json().catch(() => null);
  if (!isRecord(body) || !Object.keys(body).every((key) => allowedFields.has(key))) {
    return Response.json({ kind: "invalid", matches: [] }, { status: 400, headers });
  }
  if (activeSearches >= 8) {
    return Response.json({ kind: "busy" }, { status: 429, headers: { ...headers, "Retry-After": "2" } });
  }

  activeSearches += 1;
  try {
    const result: CatalogSearchResult = await searchBuildingCatalog({ kind: "address", ...body });
    const status = result.kind === "invalid" ? 400 : result.kind === "unavailable" ? 503 : 200;
    return Response.json(result, { status, headers });
  } finally {
    activeSearches -= 1;
  }
}
