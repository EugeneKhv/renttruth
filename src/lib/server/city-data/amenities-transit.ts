// Public transportation near a building: MTA subway stations and entrances, MTA bus stops.
// Source: Open NY (data.ny.gov). Distances are straight lines, not walking routes.
import type { AdapterResult, BlockAdapter } from "./contract.ts";
import {
  amenityPoint, amenityResult, amenitySubjectKey, circleCondition, createAmenityQuery, distanceExpression, group,
  coordinate, haversineMeters, inCity, placeName, roundMeters, short, type AmenityDependencies, type Amenities, type Candidate,
} from "./amenities-common.ts";

export const subwayDataset = "39hk-dx4f";
export const entranceDataset = "i9wp-a4ja";
export const busDataset = "2ucp-7wg5";
export const subwayRadius = 1_600;
export const busRadius = 600;

const source = { sourceId: "ny-open-data", host: "data.ny.gov" } as const;
const line = (value: string) => /^[A-Za-z0-9]{1,6}$/.test(value);
const naturalOrder = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

type Station = { complex: string; name: string; meters: number; lines: Set<string>; structure: string | null; accessible: boolean; latitude: number; longitude: number };

export function createTransitAdapter(dependencies: AmenityDependencies): BlockAdapter<Amenities> {
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<Amenities>> {
      const point = amenityPoint(building);
      if (!point) return { kind: "not_applicable", reason: "no_coordinates" };
      const query = createAmenityQuery(dependencies, signal);
      let excluded = 0;
      const busRequest = {
        nearest: true,
        ...source, dataset: busDataset, maxRows: 500,
        query: {
          select: "stop_id,stop_name,route_short_name,latitude,longitude",
          where: `${circleCondition("georeference", point, busRadius)} AND in_effect='true'`,
          order: distanceExpression("georeference", point),
        },
      };
      const [busRows, stations] = await Promise.all([
        query.rows(busRequest),
        query.rows({
          ...source, dataset: subwayDataset, maxRows: 60, nearest: true,
          query: {
            select: "complex_id,stop_name,daytime_routes,structure,ada,gtfs_latitude,gtfs_longitude",
            where: circleCondition("georeference", point, subwayRadius),
            order: distanceExpression("georeference", point),
          },
        }),
      ]);
      const complexes = new Map<string, Station>();
      for (const row of stations) {
        const complex = short(row.complex_id, 8);
        const name = placeName(row.stop_name);
        const latitude = coordinate(row.gtfs_latitude);
        const longitude = coordinate(row.gtfs_longitude);
        if (!complex || !/^\d+$/.test(complex) || !name || latitude === null || longitude === null || !inCity(latitude, longitude)) {
          excluded += 1;
          continue;
        }
        const meters = haversineMeters(point, latitude, longitude);
        const found = complexes.get(complex) ?? { complex, name, meters, lines: new Set<string>(), structure: null, accessible: false, latitude, longitude };
        for (const route of (short(row.daytime_routes, 40) ?? "").split(" ")) if (line(route)) found.lines.add(route);
        found.structure ??= placeName(row.structure);
        found.accessible ||= row.ada === "1";
        if (meters < found.meters) Object.assign(found, { meters, latitude, longitude });
        complexes.set(complex, found);
      }
      const nearest = [...complexes.values()].sort((a, b) => a.meters - b.meters).slice(0, 6);
      // The entrances of the stations that are shown: one request, by station complex.
      const entranceRows = nearest.length ? await query.rows({
        ...source, dataset: entranceDataset, maxRows: 400,
        query: {
          select: "complex_id,entrance_type,entry_allowed,entrance_latitude,entrance_longitude",
          where: `complex_id in(${nearest.map(station => `'${station.complex}'`).join(",")})`,
        },
      }) : [];
      const entrances = new Map<string, { count: number; nearestEntry: number | null }>();
      for (const row of entranceRows) {
        const complex = short(row.complex_id, 8);
        const latitude = coordinate(row.entrance_latitude);
        const longitude = coordinate(row.entrance_longitude);
        if (!complex || latitude === null || longitude === null || !inCity(latitude, longitude)) {
          excluded += 1;
          continue;
        }
        const entry = row.entry_allowed === "YES" ? haversineMeters(point, latitude, longitude) : null;
        const found = entrances.get(complex) ?? { count: 0, nearestEntry: null };
        found.count += 1;
        if (entry !== null && (found.nearestEntry === null || entry < found.nearestEntry)) found.nearestEntry = entry;
        entrances.set(complex, found);
      }
      const subway: Candidate[] = nearest.map(station => {
        const entrance = entrances.get(station.complex);
        const notes = [
          entrance && `${entrance.count} entrance${entrance.count === 1 ? "" : "s"} listed${entrance.nearestEntry === null ? ""
            : `, the nearest one with entry about ${roundMeters(entrance.nearestEntry)} m away (straight line)`}`,
          station.accessible && "Marked accessible in MTA data",
        ].filter(Boolean);
        return {
          name: station.name, address: null, meters: roundMeters(station.meters), key: station.complex, latitude: station.latitude, longitude: station.longitude,
          note: notes.length ? notes.join(". ") : null, tags: [...station.lines].sort(naturalOrder),
        };
      });

      // Bus stops: one row per stop and route; a stop is one place with all its routes.
      const stops = new Map<string, Candidate & { routes: Set<string> }>();
      for (const row of busRows) {
        const id = short(row.stop_id, 12);
        const name = placeName(row.stop_name);
        const latitude = coordinate(row.latitude);
        const longitude = coordinate(row.longitude);
        if (!id || !/^\d+$/.test(id) || !name || latitude === null || longitude === null || !inCity(latitude, longitude)) {
          excluded += 1;
          continue;
        }
        const stop = stops.get(id) ?? {
          name, address: null, latitude, longitude, meters: roundMeters(haversineMeters(point, latitude, longitude)), tags: [], note: null, key: id, routes: new Set<string>(),
        };
        const route = short(row.route_short_name, 12);
        if (route && /^[A-Za-z0-9-]{1,12}$/.test(route)) stop.routes.add(route);
        stops.set(id, stop);
      }
      const busStops = [...stops.values()].map(stop => ({ ...stop, tags: [...stop.routes].sort(naturalOrder) }));
      return amenityResult([
        group("subway", subway, subwayRadius, stations.truncated, 6),
        group("bus", busStops, busRadius, busRows.truncated, 8),
      ], excluded, query);
    },
  };
}

