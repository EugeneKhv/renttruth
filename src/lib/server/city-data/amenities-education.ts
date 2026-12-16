// Schools, school zones and child care near a building. Source: NYC Open Data, NYC Department of City
// Planning "Facilities Database" (ji82-xba5) and the DOE elementary school zones (cmjf-yawu).
// A zone is a published boundary, not an admission decision: no school is said to accept a resident.
import type { AdapterResult, BlockAdapter } from "./contract.ts";
import { SourceError } from "./errors.ts";
import {
  amenityPoint, amenityResult, amenitySubjectKey, boxCondition, createAmenityQuery, group, haversineMeters, inCity,
  coordinate, number, placeName, roundMeters, streetAddress, short, text, type AmenityDependencies, type Amenities, type Candidate, type Point,
} from "./amenities-common.ts";

export const facilitiesDataset = "ji82-xba5";
export const zoneDataset = "cmjf-yawu";
export const schoolRadius = 1_200;
export const childcareRadius = 1_000;
export const zoneSchoolYear = "2024-2025";

const source = { sourceId: "nyc-open-data", host: "data.cityofnewyork.us" } as const;

const schoolGroups = {
  "PUBLIC K-12 SCHOOLS": "Public school",
  "CHARTER K-12 SCHOOLS": "Charter school",
  "NON-PUBLIC K-12 SCHOOLS": "Non-public school",
} as const;
const childcareGroups = {
  "DAY CARE": "Day care",
  "DOE UNIVERSAL PRE-KINDERGARTEN": "DOE universal pre-K",
  "PRESCHOOLS FOR STUDENTS WITH DISABILITIES": "Preschool for students with disabilities",
} as const;

/** Level words of the DCP facility type, e.g. "ELEMENTARY SCHOOL - PUBLIC": the school level, in plain words. */
function level(factype: unknown): string | null {
  const value = short(factype, 80)?.toUpperCase() ?? "";
  for (const [word, label] of [["ELEMENTARY", "Elementary"], ["MIDDLE", "Middle"], ["HIGH", "High school"], ["K-8", "K-8"], ["K-12", "K-12"],
    ["JUNIOR", "Junior high"], ["SECONDARY", "Secondary"], ["EARLY CHILDHOOD", "Early childhood"]] as const) {
    if (value.includes(word)) return label;
  }
  return null;
}

/** Rows of the facilities database inside a square; the circle and the distance are computed here. */
async function facilities(
  query: ReturnType<typeof createAmenityQuery>, point: Point, radius: number, subgroups: Record<string, string>, extra: (row: Record<string, unknown>) => string[],
) {
  const rows = await query.rows({
    ...source, dataset: facilitiesDataset, maxRows: 500,
    query: {
      select: "facname,address,factype,facsubgrp,latitude,longitude",
      where: `facsubgrp in(${Object.keys(subgroups).map(name => `'${name}'`).join(",")}) AND ${boxCondition(point, radius)}`,
      order: "uid",
    },
  });
  let excluded = 0;
  const candidates: Candidate[] = [];
  for (const row of rows) {
    const name = placeName(row.facname);
    const latitude = coordinate(row.latitude);
    const longitude = coordinate(row.longitude);
    const subgroup = short(row.facsubgrp, 80);
    if (!name || latitude === null || longitude === null || !inCity(latitude, longitude) || !subgroup || !(subgroup in subgroups)) {
      excluded += 1;
      continue;
    }
    candidates.push({
      name, address: streetAddress(row.address), meters: roundMeters(haversineMeters(point, latitude, longitude)),
      latitude, longitude, note: null, tags: [subgroups[subgroup], ...extra(row)],
    });
  }
  return { candidates, excluded, truncated: rows.truncated };
}

export type EducationZone = { label: string; district: number | null; schoolYear: typeof zoneSchoolYear } | null;
export type Schools = Amenities & {
  /** The DOE elementary school zone of the point. Null: no zone in the dataset (not a statement about admission). */
  zone: EducationZone;
};

export function createSchoolsAdapter(dependencies: AmenityDependencies): BlockAdapter<Schools> {
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<Schools>> {
      const point = amenityPoint(building);
      if (!point) return { kind: "not_applicable", reason: "no_coordinates" };
      const query = createAmenityQuery(dependencies, signal);
      const [found, zones] = await Promise.all([
        facilities(query, point, schoolRadius, schoolGroups, row => [level(row.factype)].filter((tag): tag is string => tag !== null)),
        query.rows({
          ...source, dataset: zoneDataset, maxRows: 5,
          query: {
            select: "label,schooldist",
            where: `intersects(the_geom,'POINT(${point.longitude.toFixed(6)} ${point.latitude.toFixed(6)})')`,
            order: null,
          },
        }),
      ]);
      // Two zones for one point would be a source error; the label is a short school number list.
      if (zones.length > 1) throw new SourceError("schema");
      const label = zones.length ? text(zones[0].label, 60) : null;
      if (label !== null && !/^[A-Za-z0-9 (),&./-]{1,60}$/.test(label)) throw new SourceError("schema");
      const district = zones.length ? number(zones[0].schooldist) : null;
      const result = amenityResult([group("schools", found.candidates, schoolRadius, found.truncated)], found.excluded, query);
      return {
        ...result,
        data: { ...result.data, zone: label ? { label, district, schoolYear: zoneSchoolYear } : null },
        // The zone alone is a result: "empty" must not hide it.
        recordCount: result.recordCount + (label ? 1 : 0),
      };
    },
  };
}

export function createChildcareAdapter(dependencies: AmenityDependencies): BlockAdapter<Amenities> {
  return {
    subjectKey: amenitySubjectKey,
    async load(building, signal): Promise<AdapterResult<Amenities>> {
      const point = amenityPoint(building);
      if (!point) return { kind: "not_applicable", reason: "no_coordinates" };
      const query = createAmenityQuery(dependencies, signal);
      const found = await facilities(query, point, childcareRadius, childcareGroups, () => []);
      return amenityResult([group("childcare", found.candidates, childcareRadius, found.truncated)], found.excluded, query);
    },
  };
}
