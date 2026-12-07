export type BuildingMatch = {
  bin: string;
  address: string;
  housing: "registered" | "unknown";
};

export type SearchResult =
  | { kind: "matches" | "ambiguous"; matches: BuildingMatch[]; incomplete?: boolean }
  | { kind: "empty" | "invalid" | "unverified" | "unavailable"; matches: BuildingMatch[]; incomplete?: boolean }
  | { kind: "busy" };

export class CityDataError extends Error {
  readonly kind: "timeout" | "unavailable";

  constructor(kind: "timeout" | "unavailable") {
    super(kind === "timeout" ? "NYC data request timed out" : "NYC data unavailable");
    this.kind = kind;
  }
}

type JsonObject = Record<string, unknown>;

export function object(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : {};
}

export function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function binId(value: unknown): string | null {
  const id = typeof value === "number" ? String(value) : text(value);
  // Geosupport reserves second digits 8 and 9 for non-permanent BINs.
  return /^[1-5][0-7][0-9]{5}$/.test(id) && !id.endsWith("000000") ? id : null;
}

export function bblId(value: unknown): string | null {
  const id = typeof value === "number" ? String(value) : text(value);
  return /^[1-5][0-9]{9}$/.test(id) && !id.endsWith("000000000") ? id : null;
}

export function normalizeAddress(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 200) return null;
  const address = value
    .replace(/\s+(?:(?:APT\.?|APARTMENT|UNIT|SUITE)\s+|#\s*)[\w-]+(?=\s*,|$)/gi, "")
    .trim().replace(/\s+/g, " ");
  return /^\d[\w/-]*\s+\S/.test(address) ? address : null;
}

const boroughs = ["Manhattan", "Bronx", "Brooklyn", "Queens", "Staten Island"];

export function boroughName(bin: string): string {
  return boroughs[Number(bin[0]) - 1] ?? "";
}

function canonicalStreet(name: string): string {
  const words: Record<string, string> = {
    AV: "AVENUE", AVE: "AVENUE", ST: "STREET", RD: "ROAD", BLVD: "BOULEVARD",
    PL: "PLACE", DR: "DRIVE", CT: "COURT", LN: "LANE", PKWY: "PARKWAY",
    TER: "TERRACE", N: "NORTH", S: "SOUTH", E: "EAST", W: "WEST",
    FIRST: "1", SECOND: "2", THIRD: "3", FOURTH: "4", FIFTH: "5",
    SIXTH: "6", SEVENTH: "7", EIGHTH: "8", NINTH: "9", TENTH: "10",
  };
  return name.toUpperCase().replace(/[’']/g, "").replace(/\bBWAY\b/g, "BROADWAY")
    .replace(/\b(\d+)(?:ST|ND|RD|TH)\b/g, "$1").replace(/\./g, "")
    .trim().split(/\s+/).map((word) => words[word] ?? word).join(" ");
}

export function formatAddress(street: string, borough: string, zip: string): string {
  const title = street.trim().replace(/\s+/g, " ").replace(/\bB['’]?WAY\b/gi, "Broadway").toLowerCase().replace(/(^|\s)[a-z]/g, (letter) => letter.toUpperCase());
  return [title, borough, zip ? `NY ${zip}` : "NY"].filter(Boolean).join(", ");
}

type PadAddress = { bin: string | null; bbl: string | null; address: string };

export function padMatches(payload: unknown, input: string): PadAddress[] {
  const data = object(payload);
  if (!Array.isArray(data.features) || Array.isArray(object(data.geocoding).errors) &&
    (object(data.geocoding).errors as unknown[]).length > 0) {
    throw new CityDataError("unavailable");
  }
  const parsed = object(object(object(data.geocoding).query).parsed_text);
  const number = input.split(" ")[0].toUpperCase();
  const street = canonicalStreet(text(parsed.street) || input.split(",")[0].slice(number.length).trim());
  const places = [parsed.locality, parsed.admin].map(text).join(" ").toLowerCase();
  const explicitBorough = boroughs.find((name) =>
    new RegExp(`\\b${name}\\b`, "i").test(places) ||
    new RegExp(`(?:,|\\s)${name}(?:,|\\s|$)`, "i").test(input.replace(text(parsed.subject), "")));
  const zip = input.match(/\b\d{5}(?:-\d{4})?$/)?.[0].slice(0, 5);

  return data.features.flatMap((feature: unknown) => {
    const p = object(object(feature).properties);
    const pad = object(object(p.addendum).pad);
    const borough = text(p.borough);
    const postal = text(p.postalcode);
    if (p.source !== "nycpad" || text(p.housenumber).toUpperCase() !== number ||
      !text(p.street) || canonicalStreet(text(p.street)) !== street ||
      (explicitBorough && borough !== explicitBorough) || (zip && postal !== zip)) return [];
    const bin = binId(pad.bin);
    return [{
      bin: bin && borough && boroughName(bin) !== borough ? null : bin,
      bbl: bblId(pad.bbl),
      address: formatAddress(text(p.name) || `${number} ${text(p.street)}`, borough, postal),
    }];
  });
}

export function confirmedFootprint(bin: string, rows: JsonObject[], padBbl?: string | null) {
  // Fetch at most two rows: a second record makes this BIN unsafe to publish.
  if (!binId(bin) || rows.length !== 1 || binId(rows[0].bin) !== bin) return null;
  const row = rows[0];
  const baseBbl = bblId(row.base_bbl);
  const mapPlutoBbl = bblId(row.mappluto_bbl);
  if (padBbl && (baseBbl || mapPlutoBbl) && padBbl !== baseBbl && padBbl !== mapPlutoBbl) return null;
  return { baseBbl, mapPlutoBbl, row };
}

export async function fetchCityJson(url: URL, request = fetch, timeout = 6500): Promise<unknown> {
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await request(url, { cache: "no-store", signal });
    if (!response.ok) throw new CityDataError("unavailable");
    return await response.json();
  } catch {
    throw new CityDataError(signal.aborted ? "timeout" : "unavailable");
  }
}
