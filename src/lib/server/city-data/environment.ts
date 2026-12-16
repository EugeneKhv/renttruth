// Stage 7, "Noise & Environmental Factors". Proximity of mapped features to the building and nothing more:
// a nearby feature does not mean noise, pollution or danger, and no score is made. Distances are straight lines
// (to the nearest point of a line or lot for mapped shapes). Each group is one nearest-first list like the amenities.
import { binId } from "../../nyc-search.ts";
import type { AdapterResult, BlockAdapter } from "./contract.ts";
import {
  amenityPoint, amenityResult, amenitySubjectKey, boxCondition, circleIntersects, coordinate, createAmenityQuery, distanceExpression, group,
  haversineMeters, inCity, number, placeName, roundMeters, short, streetAddress, type AmenityDependencies, type Amenities, type Candidate,
} from "./amenities-common.ts";
import { SourceError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";

const nyc = { sourceId: "nyc-open-data", host: "data.cityofnewyork.us" } as const;

export const centerlineDataset = "inkn-q76z";
export const railDataset = "anc7-97cy";
export const facilitiesDataset = "ji82-xba5";
export const plutoDataset = "64uk-42ks";
export const permitsDataset = "rbx6-tga4";

export const highwayRadius = 400;
export const railRadius = 400;
export const stationRadius = 500;
export const industrialRadius = 300;
export const constructionRadius = 200;

const railKinds: Record<string, string> = {
  "2400": "Railroad at ground level",
  "2410": "Elevated railroad or elevated subway line",
  "2420": "Railroad on an embankment",
  "2440": "Railroad in an open cut",
};

export type ConstructionActivity = {
  /** Half the side of the square that was searched, in meters. */
  radiusMeters: number;
  /** Permits issued and not signed off, as DOB NOW records them. Not a count of sites and not a measure of noise. */
  permits: number;
  buildings: number;
  byWorkType: Array<{ type: string; permits: number }>;
};
export type Environment = Amenities & { construction: ConstructionActivity | null };

export function createEnvironmentAdapter(dependencies: AmenityDependencies): BlockAdapter<Environment> {
  const now = dependencies.now ?? Date.now;
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<Environment>> {
      const point = amenityPoint(building);
      if (!point) return { kind: "not_applicable", reason: "no_coordinates" };
      const query = createAmenityQuery(dependencies, signal);
      const lineDistance = distanceExpression("the_geom", point);
      const today = new Date(now()).toISOString().slice(0, 10);
      const [highwayRows, railRows, facilityRows, industrialRows, permitRows, permitTotal] = await Promise.all([
        query.rows({ ...nyc, dataset: centerlineDataset, maxRows: 40, nearest: true, query: {
          select: `street_name,min(${lineDistance}) AS d`,
          where: `rw_type=2 AND ${circleIntersects("the_geom", point, highwayRadius)}`, group: "street_name", order: "d" } }),
        query.rows({ ...nyc, dataset: railDataset, maxRows: 40, nearest: true, query: {
          select: `feat_code,name,min(${lineDistance}) AS d`,
          where: `feat_code in('2400','2410','2420','2440') AND ${circleIntersects("the_geom", point, railRadius)}`, group: "feat_code,name", order: "d" } }),
        query.rows({ ...nyc, dataset: facilitiesDataset, maxRows: 80, query: {
          select: "facname,address,factype,latitude,longitude",
          where: `factype in('FIREHOUSE','HOSPITAL','ACUTE CARE HOSPITAL','CEMETERY') AND ${boxCondition(point, stationRadius)}`, order: "uid" } }),
        // PLUTO has no usable geometry column: tax lots are found by their published point, so a large lot whose edge is near can be missed.
        query.rows({ ...nyc, dataset: plutoDataset, maxRows: 80, query: {
          select: "address,latitude,longitude", where: `landuse=6 AND ${boxCondition(point, industrialRadius)}`, order: "bbl" } }),
        query.rows({ ...nyc, dataset: permitsDataset, maxRows: 40, nearest: true, query: {
          select: "work_type,count(1) AS n,count(distinct bin) AS buildings",
          where: `permit_status='Permit Issued' AND expired_date>='${today}T00:00:00.000' AND ${boxCondition(point, constructionRadius)}`, group: "work_type", order: "n DESC" } }),
        query.rows({ ...nyc, dataset: permitsDataset, maxRows: 1, nearest: true, query: {
          select: "count(1) AS n,count(distinct bin) AS buildings",
          where: `permit_status='Permit Issued' AND expired_date>='${today}T00:00:00.000' AND ${boxCondition(point, constructionRadius)}`, group: "", order: null } }).catch(() => null),
      ]);
      let excluded = 0;
      const highways: Candidate[] = [];
      for (const row of highwayRows) {
        const name = placeName(row.street_name);
        const meters = number(row.d);
        if (!name || meters === null || meters < 0) { excluded += 1; continue; }
        highways.push({ name, key: name.toLowerCase(), address: null, meters: roundMeters(meters), tags: ["Highway"], note: null });
      }
      const rails: Candidate[] = [];
      for (const row of railRows) {
        const kind = railKinds[String(row.feat_code)];
        const meters = number(row.d);
        const named = placeName(row.name);
        if (!kind || meters === null || meters < 0) { excluded += 1; continue; }
        const name = !named || /^no name$/i.test(named) ? "Unnamed line" : named;
        rails.push({ name, key: `${name}|${row.feat_code}`.toLowerCase(), address: null, meters: roundMeters(meters), tags: [kind], note: null });
      }
      const fire: Candidate[] = [];
      const hospitals: Candidate[] = [];
      const cemeteries: Candidate[] = [];
      for (const row of facilityRows) {
        const name = placeName(row.facname);
        const latitude = coordinate(row.latitude);
        const longitude = coordinate(row.longitude);
        const type = short(row.factype, 40);
        if (!name || !type || latitude === null || longitude === null || !inCity(latitude, longitude)) { excluded += 1; continue; }
        const place: Candidate = { name, address: streetAddress(row.address), latitude, longitude, tags: [], note: null,
          meters: roundMeters(haversineMeters(point, latitude, longitude)) };
        if (type === "FIREHOUSE") fire.push({ ...place, tags: ["Fire station"] });
        else if (type === "CEMETERY") cemeteries.push({ ...place, tags: ["Cemetery"] });
        else hospitals.push({ ...place, tags: ["Hospital"] });
      }
      const industrial: Candidate[] = [];
      for (const row of industrialRows) {
        const address = streetAddress(row.address);
        const latitude = coordinate(row.latitude);
        const longitude = coordinate(row.longitude);
        if (!address || latitude === null || longitude === null || !inCity(latitude, longitude)) { excluded += 1; continue; }
        industrial.push({ name: address, key: address.toLowerCase(), address: null, latitude, longitude, meters: roundMeters(haversineMeters(point, latitude, longitude)),
          tags: ["Industrial and manufacturing land use"], note: "Lot position, not the outline of the lot" });
      }
      const permits = permitRows.map(row => ({ type: short(row.work_type, 40), permits: number(row.n) }))
        .filter((row): row is { type: string; permits: number } => !!row.type && /^[A-Za-z0-9 &/,.()'-]{1,40}$/.test(row.type) && row.permits !== null && row.permits > 0);
      const totals = permitTotal?.[0];
      const permitCount = totals ? number(totals.n) : null;
      const buildingCount = totals ? number(totals.buildings) : null;
      const construction: ConstructionActivity | null = permitCount === null || buildingCount === null ? null
        : { radiusMeters: constructionRadius, permits: permitCount, buildings: buildingCount, byWorkType: permits.slice(0, 8) };
      const result = amenityResult([
        group("highways", highways, highwayRadius, highwayRows.truncated, 5),
        group("rail", rails, railRadius, railRows.truncated, 6),
        group("fire_stations", fire, stationRadius, facilityRows.truncated, 5),
        group("hospitals", hospitals, stationRadius, facilityRows.truncated, 5),
        group("cemeteries", cemeteries, stationRadius, facilityRows.truncated, 5),
        group("industrial", industrial, industrialRadius, industrialRows.truncated, 5),
      ], excluded, query);
      return { ...result, data: { ...result.data, construction } };
    },
  };
}

// ------------------------------------------------------------ flood zone (FEMA)

export const femaLayer = "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query";

export type FloodZone = {
  /** FEMA flood zone letter code as published (for example AE, X); null: the point is outside the mapped area. */
  zone: string | null;
  subtype: string | null;
  /** True for the 1 %-annual-chance (special) flood hazard area. */
  specialFloodHazardArea: boolean | null;
};

export function createFloodAdapter(dependencies: { gateway: Gateway }): BlockAdapter<FloodZone> {
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<FloodZone>> {
      const point = amenityPoint(building);
      if (!point || !binId(building.bin)) return { kind: "not_applicable", reason: "no_coordinates" };
      const url = new URL(femaLayer);
      url.searchParams.set("geometry", `${point.longitude},${point.latitude}`);
      for (const [key, value] of Object.entries({ geometryType: "esriGeometryPoint", inSR: "4326", spatialRel: "esriSpatialRelIntersects",
        outFields: "FLD_ZONE,ZONE_SUBTY,SFHA_TF", returnGeometry: "false", f: "json" })) url.searchParams.set(key, value);
      return dependencies.gateway.getJson("fema-nfhl", url, { Accept: "application/json" }, signal, ({ body, lastModified }) => {
        const features = (body as { features?: unknown } | null)?.features;
        if (!Array.isArray(features) || (body as { error?: unknown }).error) throw new SourceError("schema");
        // Several overlapping polygons: the special flood hazard area wins, otherwise the first one.
        const rows = features.map(item => (item as { attributes?: Record<string, unknown> }).attributes ?? {});
        const chosen = rows.find(row => row.SFHA_TF === "T") ?? rows[0];
        const zone = chosen ? short(chosen.FLD_ZONE, 17) : null;
        if (chosen && (!zone || !/^[A-Z0-9 ]{1,17}$/.test(zone))) throw new SourceError("schema");
        const data: FloodZone = {
          zone: chosen ? zone : null,
          subtype: chosen ? short(chosen.ZONE_SUBTY, 76) : null,
          specialFloodHazardArea: chosen ? (chosen.SFHA_TF === "T" ? true : chosen.SFHA_TF === "F" ? false : null) : null,
        };
        return { kind: "data" as const, data, recordCount: chosen ? 1 : 0, complete: true, sourceUpdatedAt: lastModified, from: null, to: null };
      });
    },
  };
}
