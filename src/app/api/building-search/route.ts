import { searchBuildings } from "@/lib/nyc-data";
import { CityDataError, normalizeAddress } from "@/lib/nyc-search";

let activeSearches = 0;

export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  const body = await request.json().catch(() => null);
  const address = normalizeAddress(body?.address);
  if (!address) return Response.json({ kind: "invalid" }, { status: 400, headers });
  if (activeSearches >= 8) {
    return Response.json({ kind: "busy" }, { status: 429, headers: { ...headers, "Retry-After": "2" } });
  }

  activeSearches += 1;
  try {
    return Response.json(await searchBuildings(address), { headers });
  } catch (error) {
    if (error instanceof CityDataError) {
      return Response.json({ kind: error.kind }, { status: error.kind === "timeout" ? 504 : 503, headers });
    }
    throw error;
  } finally {
    activeSearches -= 1;
  }
}
