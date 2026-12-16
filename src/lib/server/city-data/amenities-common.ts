// Shared by the "Neighborhood & Amenities" blocks (stage 6). Everything here returns names, short
// labels and distances only. The distance is the straight line between two published coordinates
// (or from the point to the edge of a mapped area); it is never a walking route or a walking time.
import { binId } from "../../nyc-search.ts";
import type { BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import type { HpdDependencies } from "./hpd-common.ts";
import { querySocrata, type SocrataHost, type SocrataQuery } from "./socrata.ts";

export type AmenityDependencies = HpdDependencies;
export type Point = { latitude: number; longitude: number };

export type Place = {
  name: string;
  /** Street address as the source publishes it, when it has one. */
  address: string | null;
  /** Straight-line distance, rounded to 10 m. */
  meters: number;
  /** Short labels: subway lines, bus routes, type of facility. */
  tags: string[];
  /** One short factual line (entrances, number of meters, floor area). */
  note: string | null;
  /** Published position of the place (about 1 m), for the map; absent when the source gives only an area. */
  latitude?: number;
  longitude?: number;
};

export type PlaceGroup = {
  id: string;
  /** Nearest first, never more than `maxPlaces`. */
  places: Place[];
  /** The search radius that was used, in meters. "Nothing found" only ever means "nothing in this dataset within this radius". */
  radiusMeters: number;
  /** True when the source holds more places inside the radius than are shown. */
  more: boolean;
};

export type Amenities = {
  groups: PlaceGroup[];
  /** Records dropped for a wrong, missing or out-of-city coordinate or an unusable name; not shown. */
  excludedRecords: number;
};

export const maxPlaces = 10;

// New York City with a margin: a coordinate outside it is a source or catalog error.
const bounds = { south: 40.4, north: 41.0, west: -74.35, east: -73.6 };

export function inCity(latitude: number, longitude: number) {
  return Number.isFinite(latitude) && Number.isFinite(longitude)
    && latitude > bounds.south && latitude < bounds.north && longitude > bounds.west && longitude < bounds.east;
}

export function amenityPoint(building: BuildingContext): Point | null {
  const point = building.coordinates;
  return point && inCity(point.latitude, point.longitude) ? point : null;
}

/** Without coordinates the adapter itself answers "no_coordinates". */
export function amenitySubjectKey(building: BuildingContext): string | null {
  const bin = binId(building.bin);
  const point = building.coordinates;
  return bin ? `${bin}:${point ? `${point.latitude.toFixed(6)},${point.longitude.toFixed(6)}` : ""}` : null;
}

export function haversineMeters(a: Point, latitude: number, longitude: number) {
  const rad = Math.PI / 180;
  const dLat = (latitude - a.latitude) * rad;
  const dLon = (longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(latitude * rad) * Math.sin(dLon / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(h));
}

export const roundMeters = (meters: number) => Math.round(meters / 10) * 10;

/** Latitude and longitude limits of a square that contains the circle. Numbers only, fixed precision. */
export function boxCondition(point: Point, radiusMeters: number, latitudeColumn = "latitude", longitudeColumn = "longitude") {
  const dLat = radiusMeters / 111_194.9;
  const dLon = radiusMeters / (111_194.9 * Math.cos(point.latitude * Math.PI / 180));
  const f = (value: number) => value.toFixed(6);
  return `${latitudeColumn} between ${f(point.latitude - dLat)} and ${f(point.latitude + dLat)}`
    + ` AND ${longitudeColumn} between ${f(point.longitude - dLon)} and ${f(point.longitude + dLon)}`;
}

export const circleCondition = (column: string, point: Point, radiusMeters: number) =>
  `within_circle(${column},${point.latitude.toFixed(6)},${point.longitude.toFixed(6)},${radiusMeters})`;

/**
 * Polygon datasets (parks, athletic facilities): Socrata's within_circle tests a representative point of
 * the shape, so a large park whose edge is near would be missed. A polygon that contains the circle and
 * the "intersects" function find every shape that touches the circle; exact distances are filtered afterwards.
 */
export function circleIntersects(column: string, point: Point, radiusMeters: number, sides = 32) {
  const outer = radiusMeters / Math.cos(Math.PI / sides); // the polygon is outside the circle, never inside it
  const kx = 111_194.9 * Math.cos(point.latitude * Math.PI / 180);
  const vertices = Array.from({ length: sides + 1 }, (_, index) => {
    const angle = 2 * Math.PI * (index % sides) / sides;
    return `${(point.longitude + outer * Math.sin(angle) / kx).toFixed(6)} ${(point.latitude + outer * Math.cos(angle) / 111_194.9).toFixed(6)}`;
  });
  return `intersects(${column},'POLYGON((${vertices.join(",")}))')`;
}

export const distanceExpression = (column: string, point: Point) =>
  `distance_in_meters(${column},'POINT(${point.longitude.toFixed(6)} ${point.latitude.toFixed(6)})')`;

/** Collects the completeness and update time of the requests of one load. */
export function createAmenityQuery(dependencies: AmenityDependencies, signal: AbortSignal) {
  const updates: Array<string | null> = [];
  let complete = true;
  return {
    /**
     * `nearest`: the request is ordered by distance, so a truncated answer still holds the nearest places
     * and only says that more exist (`truncated`). Otherwise a truncated answer makes the block partial.
     */
    async rows(request: { sourceId: string; host: SocrataHost; dataset: string; maxRows: number; query: SocrataQuery; nearest?: boolean; urlRows?: number; shareMs?: number }) {
      const result = await querySocrata({ ...request, parseRow: row => row }, dependencies, signal);
      if (!request.nearest) complete &&= result.complete;
      updates.push(result.sourceUpdatedAt);
      return Object.assign(result.items, { truncated: !result.complete });
    },
    complete: () => complete,
    /** The oldest update time: nothing is claimed to be newer than it is. */
    sourceUpdatedAt: () => updates.every(Boolean) ? (updates as string[]).sort()[0] ?? null : null,
  };
}

export function text(value: unknown, maxLength = 120): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > maxLength) throw new SourceError("schema");
  return value;
}

/** Short text of a record; anything else (not text, too long) is a bad value of that record, never a failure of the block. */
export function short(value: unknown, maxLength = 120): string | null {
  return typeof value === "string" && value !== "" && value.length <= maxLength ? value : null;
}

/** A coordinate that is not a finite number is a bad record (dropped by the caller), not a schema failure. */
export function coordinate(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

export function number(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) throw new SourceError("schema");
  return parsed;
}

const titleWords = new Set(["st", "dr", "mt", "ft", "rd", "sq"]);
const acronyms = new Set(["ymca", "ymha", "nyc", "nyu", "cuny", "suny", "cdc", "llc", "hs", "ms", "ps", "usa", "dsny", "mta", "ii", "iii"]);
const small = new Set(["the", "of", "and", "for", "at", "in", "to", "a", "on"]);

/** A name the source writes in capitals becomes readable; mixed-case names are kept. Anything odd is refused. */
export function placeName(value: unknown): string | null {
  // A name that is not text or is too long is a bad record, dropped by the caller; it never fails the block.
  const raw = typeof value === "string" && value.length <= 300 ? value.replace(/\s+/g, " ").trim() : null;
  if (!raw || !/^[\p{L}\p{N} &/,.()'’‘"“”–—#+:;*%@!-]{1,140}$/u.test(raw)) return null;
  if (raw !== raw.toUpperCase()) return raw;
  return raw.toLowerCase().split(/([ /-])/).map((word, index) => {
    if (/^[ /-]$/.test(word)) return word;
    if (index > 0 && small.has(word)) return word;
    if (/\d/.test(word) && /[a-z]/.test(word) && word.length <= 8 && !/^\d+(st|nd|rd|th)$/.test(word)) return word.toUpperCase(); // 39308a
    if (acronyms.has(word.replace(/[.,]/g, ""))) return word.toUpperCase();
    if (/^(?:[a-z]\.)+[a-z]?\.?$/.test(word)) return word.toUpperCase(); // p.s., i.s.
    if (!titleWords.has(word.replace(".", "")) && /^[a-z]{1,4}$/.test(word.replace(".", "")) && !/[aeiou]/.test(word)) return word.toUpperCase(); // ps, ymca
    return word.replace(/^([("']?)(\p{L})/u, (_, prefix: string, first: string) => prefix + first.toUpperCase());
  }).join("");
}

export function streetAddress(...parts: unknown[]): string | null {
  const joined = parts.map(part => (typeof part === "string" ? part.trim() : "")).filter(Boolean).join(" ").replace(/\s+/g, " ");
  if (!joined || joined.length > 120 || !/^[\p{L}\p{N} &/,.()'’‘"“”–—#+:;*%@-]+$/u.test(joined)) return null;
  return joined === joined.toUpperCase() ? placeName(joined) : joined;
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export type Candidate = Place & { latitude?: number; longitude?: number; key?: string };

/**
 * Removes the same place listed twice (the same name at the same point, within about 10 m, or at the same address), keeping the nearest listing and the labels of all, then returns the nearest `limit`.
 */
function distanceBetween(a: Point, b: Point) {
  return haversineMeters(a, b.latitude, b.longitude);
}

function levenshtein(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const saved = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = saved;
    }
  }
  return row[b.length];
}

/** The same name, allowing the small differences with which two registers write one site ("Bumble Bees R Us", "Bumblebees R Us"). */
function similarName(a: string, b: string) {
  const x = normalize(a).replace(/ /g, "");
  const y = normalize(b).replace(/ /g, "");
  if (x === y) return true;
  const shortest = Math.min(x.length, y.length);
  return shortest >= 8 && (x.startsWith(y.slice(0, 10)) || y.startsWith(x.slice(0, 10)) || levenshtein(x, y) <= Math.ceil(shortest * 0.15));
}

/**
 * Removes the same place listed twice: the same name (or a very similar one) at the same address or
 * within about 15 m. The nearest listing is kept with the labels of all. Then the nearest `limit` are returned.
 */
export function nearestPlaces(candidates: Candidate[], limit = maxPlaces): { places: Place[]; total: number } {
  const merged: Candidate[] = [];
  for (const candidate of [...candidates].sort((a, b) => a.meters - b.meters || a.name.localeCompare(b.name))) {
    const found = merged.find(other => {
      if (candidate.key !== undefined || other.key !== undefined) return candidate.key === other.key;
      if (!similarName(candidate.name, other.name)) return false;
      if (candidate.address && other.address && normalize(candidate.address) === normalize(other.address)) return true;
      return candidate.latitude !== undefined && candidate.longitude !== undefined && other.latitude !== undefined && other.longitude !== undefined
        && distanceBetween({ latitude: candidate.latitude, longitude: candidate.longitude }, { latitude: other.latitude, longitude: other.longitude }) <= 15;
    });
    if (!found) {
      merged.push({ ...candidate, tags: [...candidate.tags] });
      continue;
    }
    for (const tag of candidate.tags) if (!found.tags.includes(tag)) found.tags.push(tag);
    found.note ??= candidate.note;
  }
  return {
    total: merged.length,
    places: merged.slice(0, limit).map(({ name, address, meters, tags, note, latitude, longitude }) => ({
      name, address, meters, tags, note,
      ...(latitude !== undefined && longitude !== undefined && inCity(latitude, longitude) ? { latitude: Math.round(latitude * 1e5) / 1e5, longitude: Math.round(longitude * 1e5) / 1e5 } : {}),
    })),
  };
}

export function group(id: string, candidates: Candidate[], radiusMeters: number, truncated: boolean, limit = maxPlaces): PlaceGroup {
  const { places, total } = nearestPlaces(candidates.filter(candidate => candidate.meters <= radiusMeters + 5), limit);
  return { id, places, radiusMeters, more: total > places.length || truncated };
}

export const amenityResult = (groups: PlaceGroup[], excludedRecords: number, query: ReturnType<typeof createAmenityQuery>) => ({
  kind: "data" as const,
  data: { groups, excludedRecords } satisfies Amenities,
  recordCount: groups.reduce((sum, item) => sum + item.places.length, 0),
  complete: query.complete(),
  sourceUpdatedAt: query.sourceUpdatedAt(),
  from: null,
  to: null,
});
