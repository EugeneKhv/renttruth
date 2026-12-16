// Parking, food stores, health care, parks and libraries near a building.
import type { AdapterResult, BlockAdapter } from "./contract.ts";
import {
  amenityPoint, amenityResult, amenitySubjectKey, boxCondition, circleCondition, circleIntersects, createAmenityQuery, distanceExpression, group,
  coordinate, haversineMeters, inCity, number, placeName, roundMeters, streetAddress, short, type AmenityDependencies, type Amenities, type Candidate,
} from "./amenities-common.ts";
import { facilitiesDataset } from "./amenities-education.ts";

const nyc = { sourceId: "nyc-open-data", host: "data.cityofnewyork.us" } as const;

// ---------------------------------------------------------------- parking

export const metersDataset = "693u-uax6";
export const meterRadius = 400;

const streetLabel = (value: unknown) => {
  const name = short(value, 60);
  return name && /^[A-Za-z0-9 &/.'-]{1,60}$/.test(name) ? placeName(name) : null;
};
const hoursLabel = (value: unknown) => {
  const hours = short(value, 120);
  return hours && /^[A-Za-z0-9 :/,.()&+-]{1,120}$/.test(hours) ? hours : null;
};

/**
 * DOT parking meters: where metered parking exists, grouped by street segment, and municipal
 * facilities that have meters. It says nothing about free spaces, garages or parking rules.
 */
export function createParkingAdapter(dependencies: AmenityDependencies): BlockAdapter<Amenities> {
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<Amenities>> {
      const point = amenityPoint(building);
      if (!point) return { kind: "not_applicable", reason: "no_coordinates" };
      const query = createAmenityQuery(dependencies, signal);
      const rows = await query.rows({
        ...nyc, dataset: metersDataset, maxRows: 400, nearest: true,
        query: {
          select: "meter_number,facility,parking_facility_name,on_street,from_street,to_street,side_of_street,meter_hours,lat,long",
          where: `status='Active' AND ${circleCondition("location", point, meterRadius)}`,
          order: distanceExpression("location", point),
        },
      });
      let excluded = 0;
      const seen = new Set<string>();
      const streets = new Map<string, Candidate & { meters_: number }>();
      const facilities = new Map<string, Candidate & { meters_: number }>();
      for (const row of rows) {
        const meter = short(row.meter_number, 20);
        const latitude = coordinate(row.lat);
        const longitude = coordinate(row.long);
        if (!meter || seen.has(meter) || latitude === null || longitude === null || !inCity(latitude, longitude)) {
          if (!meter || !seen.has(meter)) excluded += 1; // a repeated meter number is a duplicate, not an error
          continue;
        }
        seen.add(meter);
        const meters = roundMeters(haversineMeters(point, latitude, longitude));
        const hours = hoursLabel(row.meter_hours);
        const facility = streetLabel(row.parking_facility_name);
        const onStreet = streetLabel(row.on_street);
        const from = streetLabel(row.from_street);
        const to = streetLabel(row.to_street);
        const side = short(row.side_of_street, 2);
        const target = facility ? facilities : streets;
        const name = facility ?? (onStreet ? `${onStreet}${from && to ? `, between ${from} and ${to}` : ""}${side ? ` (${side} side)` : ""}` : null);
        if (!name) {
          excluded += 1;
          continue;
        }
        const found = target.get(name) ?? { name, address: null, meters, latitude, longitude, tags: [], note: null, key: name, meters_: 0 };
        found.meters_ += 1;
        if (meters < found.meters) Object.assign(found, { meters, latitude, longitude });
        if (hours && !found.tags.includes(hours) && found.tags.length < 3) found.tags.push(hours);
        target.set(name, found);
      }
      const finish = (map: Map<string, Candidate & { meters_: number }>) => [...map.values()].map(({ meters_, ...place }) => ({
        ...place, note: `${meters_} active meter${meters_ === 1 ? "" : "s"} within ${meterRadius} m`,
      }));
      return amenityResult([
        group("street_meters", finish(streets), meterRadius, rows.truncated),
        group("municipal_facilities", finish(facilities), meterRadius, rows.truncated),
      ], excluded, query);
    },
  };
}

// ---------------------------------------------------------------- food stores

export const foodDataset = "9a8c-vfzj";
export const foodRadius = 800;

/** NYS Agriculture and Markets licensed retail food stores (Open NY). A licence is not proof of a full grocery. */
export function createGroceriesAdapter(dependencies: AmenityDependencies): BlockAdapter<Amenities> {
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<Amenities>> {
      const point = amenityPoint(building);
      if (!point) return { kind: "not_applicable", reason: "no_coordinates" };
      const query = createAmenityQuery(dependencies, signal);
      const base = { sourceId: "ny-open-data", host: "data.ny.gov", dataset: foodDataset } as const;
      // The reported floor area is deliberately not requested: it is unreliable, so stores are not classified by size.
      const select = "license_number,dba_name,street_number,street_name,georeference";
      const near = await query.rows({ ...base, maxRows: 60, nearest: true, query: {
        select, where: `operation_type='Store' AND ${circleCondition("georeference", point, foodRadius)}`,
        order: distanceExpression("georeference", point) } });
      let excluded = 0;
      const parse = (rows: Record<string, unknown>[]) => {
        const out: Candidate[] = [];
        for (const row of rows) {
          const geo = row.georeference as { coordinates?: unknown } | undefined;
          const coordinates = Array.isArray(geo?.coordinates) ? geo.coordinates : [];
          const longitude = typeof coordinates[0] === "number" ? coordinates[0] : null;
          const latitude = typeof coordinates[1] === "number" ? coordinates[1] : null;
          const licence = short(row.license_number, 20);
          // The trade name only: the legal entity of a small store can be a private person.
          const name = placeName(row.dba_name);
          if (!licence || !name || latitude === null || longitude === null || !inCity(latitude, longitude)) {
            excluded += 1;
            continue;
          }
          out.push({
            name, address: streetAddress(row.street_number, row.street_name), latitude, longitude,
            meters: roundMeters(haversineMeters(point, latitude, longitude)), tags: [], note: null,
          });
        }
        return out;
      };
      return amenityResult([group("food_stores", parse(near), foodRadius, near.truncated)], excluded, query);
    },
  };
}

// ---------------------------------------------------------------- health care

export const healthDataset = "vn5v-hh5r";
export const hospitalRadius = 8_000;
export const clinicRadius = 2_500;

const clinicTypes = { DTC: "Diagnostic and treatment center", "DTC-EC": "Treatment center extension clinic", "HOSP-EC": "Hospital extension clinic" } as const;

/** NYS Department of Health Article 28 hospitals and clinics. Private doctors' offices are not in this dataset. */
export function createHealthcareAdapter(dependencies: AmenityDependencies): BlockAdapter<Amenities> {
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<Amenities>> {
      const point = amenityPoint(building);
      if (!point) return { kind: "not_applicable", reason: "no_coordinates" };
      const query = createAmenityQuery(dependencies, signal);
      const base = { sourceId: "ny-health-data", host: "health.data.ny.gov", dataset: healthDataset } as const;
      const select = "facility_name,fac_desc_short,address1,latitude,longitude";
      const [hospitals, clinics] = await Promise.all([
        query.rows({ ...base, maxRows: 15, nearest: true, query: { select, where: `fac_desc_short='HOSP' AND ${circleCondition("facility_location", point, hospitalRadius)}`,
          order: distanceExpression("facility_location", point) } }),
        query.rows({ ...base, maxRows: 80, nearest: true, query: { select,
          where: `fac_desc_short in('DTC','DTC-EC','HOSP-EC') AND ${circleCondition("facility_location", point, clinicRadius)}`,
          order: distanceExpression("facility_location", point) } }),
      ]);
      let excluded = 0;
      const parse = (rows: Record<string, unknown>[], label: (code: string) => string | null) => {
        const out: Candidate[] = [];
        for (const row of rows) {
          const name = placeName(row.facility_name);
          const latitude = coordinate(row.latitude);
          const longitude = coordinate(row.longitude);
          const code = short(row.fac_desc_short, 12);
          const tag = code ? label(code) : null;
          if (!name || !tag || latitude === null || longitude === null || !inCity(latitude, longitude)) {
            excluded += 1;
            continue;
          }
          out.push({ name, address: streetAddress(row.address1), latitude, longitude, note: null, tags: [tag],
            meters: roundMeters(haversineMeters(point, latitude, longitude)) });
        }
        return out;
      };
      return amenityResult([
        group("hospitals", parse(hospitals, code => (code === "HOSP" ? "Hospital" : null)), hospitalRadius, hospitals.truncated, 5),
        group("clinics", parse(clinics, code => clinicTypes[code as keyof typeof clinicTypes] ?? null), clinicRadius, clinics.truncated),
      ], excluded, query);
    },
  };
}

// ---------------------------------------------------------------- parks and recreation

export const parksDataset = "enfh-gkve";
export const athleticDataset = "qnem-b8re";
export const parkRadius = 1_200;
export const sportsRadius = 1_000;
export const libraryRadius = 2_000;

const parkTypes = new Set(["Flagship Park", "Community Park", "Neighborhood Park", "Nature Area", "Recreational Field/Courts",
  "Waterfront Facility", "Historic House Park"]);
const playgroundTypes = new Set(["Playground", "Jointly Operated Playground"]);

export const sportLabels: Record<string, string> = {
  BKB: "Basketball", HDB: "Handball", TNS: "Tennis", SFB: "Softball", SCR: "Soccer", BSB: "Baseball", VLB: "Volleyball",
  FTB: "Football", TRK: "Track and field", CRK: "Cricket", BOC: "Bocce", HKY: "Hockey", PKB: "Pickleball", NTB: "Netball",
  RBY: "Rugby", FFB: "Flag football", MPPA: "Multi-purpose play area",
};

/** NYC Parks properties (distance to the nearest edge of the mapped area), athletic facilities and public libraries. */
/** The centre of the bounding box of a park: only an approximate marker, it can lie outside an irregular park. */
function boxCentre(value: unknown): { latitude: number; longitude: number } | Record<string, never> {
  const ring = (value as { coordinates?: unknown[][][][] } | undefined)?.coordinates?.[0]?.[0];
  if (!Array.isArray(ring)) return {};
  const xs = ring.map(pair => Number(pair?.[0]));
  const ys = ring.map(pair => Number(pair?.[1]));
  if (![...xs, ...ys].every(Number.isFinite) || !xs.length) return {};
  const longitude = (Math.min(...xs) + Math.max(...xs)) / 2;
  const latitude = (Math.min(...ys) + Math.max(...ys)) / 2;
  return inCity(latitude, longitude) ? { latitude, longitude } : {};
}

export function createParksAdapter(dependencies: AmenityDependencies): BlockAdapter<Amenities> {
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<Amenities>> {
      const point = amenityPoint(building);
      if (!point) return { kind: "not_applicable", reason: "no_coordinates" };
      const query = createAmenityQuery(dependencies, signal);
      const distance = distanceExpression("multipolygon", point);
      const [parkRows, sportRows, libraryRows] = await Promise.all([
        query.rows({ ...nyc, dataset: parksDataset, maxRows: 120, nearest: true, query: {
          // One row per park: the distance to its nearest edge and the box around its polygons (for an approximate map marker).
          select: `signname,typecategory,max(address) AS address,min(${distance}) AS d,extent(multipolygon) AS box`,
          where: `${circleIntersects("multipolygon", point, parkRadius)} AND (retired IS NULL OR retired=false)`, group: "signname,typecategory", order: "d" } }),
        query.rows({ ...nyc, dataset: athleticDataset, maxRows: 40, nearest: true, query: {
          select: `primary_sport,count(1) AS n,min(${distance}) AS d`,
          where: `${circleIntersects("multipolygon", point, sportsRadius)} AND featurestatus='Active'`, group: "primary_sport", order: "d" } }),
        query.rows({ ...nyc, dataset: facilitiesDataset, maxRows: 60, query: {
          select: "facname,address,latitude,longitude",
          where: `facsubgrp='PUBLIC LIBRARIES' AND ${boxCondition(point, libraryRadius)}`, order: "uid" } }),
      ]);
      let excluded = 0;
      const parks: Candidate[] = [];
      const playgrounds: Candidate[] = [];
      for (const row of parkRows) {
        const name = placeName(row.signname);
        const type = short(row.typecategory, 40);
        const meters = number(row.d);
        if (!name || !type || meters === null || meters < 0) {
          excluded += 1;
          continue;
        }
        // One park is often several mapped polygons with one name: it is one place, at its nearest edge.
        const centre = boxCentre(row.box);
        const place: Candidate = {
          name, key: name.toLowerCase(), address: streetAddress(row.address), meters: roundMeters(meters), tags: [], ...centre,
          note: meters < 5 ? "The point lies inside or at the edge of the mapped area" : null,
        };
        if (parkTypes.has(type)) parks.push({ ...place, tags: [type] });
        else if (playgroundTypes.has(type)) playgrounds.push({ ...place, tags: [type === "Playground" ? "Playground" : "Jointly operated playground"] });
        // Plazas, strips, gardens, undeveloped land and the like are not listed.
      }
      const sports: Candidate[] = [];
      for (const row of sportRows) {
        const code = short(row.primary_sport, 8) ?? "";
        const meters = number(row.d);
        const n = number(row.n);
        if (meters === null || n === null) {
          excluded += 1;
          continue;
        }
        const label = sportLabels[code];
        sports.push({ name: label ?? "Other sport", address: null, meters: roundMeters(meters), tags: [], key: label ?? "other",
          note: `${n} active facilit${n === 1 ? "y" : "ies"} within ${sportsRadius} m` });
      }
      const libraries: Candidate[] = [];
      for (const row of libraryRows) {
        const name = placeName(row.facname);
        const latitude = coordinate(row.latitude);
        const longitude = coordinate(row.longitude);
        if (!name || latitude === null || longitude === null || !inCity(latitude, longitude)) {
          excluded += 1;
          continue;
        }
        libraries.push({ name, address: streetAddress(row.address), latitude, longitude, note: null, tags: [],
          meters: roundMeters(haversineMeters(point, latitude, longitude)) });
      }
      return amenityResult([
        group("parks", parks, parkRadius, parkRows.truncated),
        group("playgrounds", playgrounds, parkRadius, parkRows.truncated),
        group("sports", sports, sportsRadius, sportRows.truncated),
        group("libraries", libraries, libraryRadius, libraryRows.truncated, 5),
      ], excluded, query);
    },
  };
}

