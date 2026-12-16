import { searchBuildingCatalog } from "@/lib/server/building-catalog-search";
import type { CatalogSearchResult } from "@/lib/server/catalog-search-core";
import { clientKeyOrNull } from "@/lib/server/client-address";
import { createClientGate } from "@/lib/server/client-gate";
import { boundedBody } from "@/lib/server/request-body";

// Eight shared slots; one network may hold two of them and ask 120 times a minute (a household or an office fits).
const gate = createClientGate({ slots: 8, perClientSlots: 2, perMinute: 120 });
const allowedFields = new Set(["address", "borough", "zip"]);
const maxBodyBytes = 2_048;

export const runtime = "nodejs";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return Response.json({ kind: "invalid", matches: [] }, { status: 415, headers });
  }
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBodyBytes)) {
    return Response.json({ kind: "invalid", matches: [] }, { status: 413, headers });
  }
  const entry = gate.enter(clientKeyOrNull(request, "search:"));
  if (!entry.ok) {
    return Response.json({ kind: entry.reason === "busy" ? "busy" : "limited" }, {
      status: 429, headers: { ...headers, "Retry-After": String(entry.retryAfter) },
    });
  }
  try {
    const raw = await boundedBody(request, maxBodyBytes);
    let body: unknown = null;
    try { body = raw ? JSON.parse(raw.toString("utf8")) : null; } catch { body = null; }
    if (!isRecord(body) || !Object.keys(body).every((key) => allowedFields.has(key))) {
      return Response.json({ kind: "invalid", matches: [] }, { status: 400, headers });
    }
    const result: CatalogSearchResult = await searchBuildingCatalog({ kind: "address", ...body });
    const status = result.kind === "invalid" ? 400 : result.kind === "unavailable" ? 503 : 200;
    return Response.json(result, { status, headers });
  } finally {
    entry.release();
  }
}
