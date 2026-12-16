// Pure helpers of the neighborhood map: which loaded places are drawn, and the radius ring. No browser or React code.
import type { Amenities } from "./server/city-data/amenities-common.ts";
import type { BlockEnvelope } from "./server/city-data/contract.ts";

export type MapPoint = { latitude: number; longitude: number };

/** What can be drawn: places of the blocks the visitor has already loaded. The map asks no source for anything. */
export const mapCategories = [
  { id: "transit", label: "Subway stations and bus stops", color: "#1d4ed8", blocks: ["transit-nearby"] },
  { id: "parking", label: "Parking meters", color: "#4b5563", blocks: ["parking-nearby"] },
  { id: "schools", label: "Schools and child care", color: "#b45309", blocks: ["schools-nearby", "childcare-nearby"] },
  { id: "shopping", label: "Food stores", color: "#15803d", blocks: ["groceries-nearby"] },
  { id: "health", label: "Hospitals and clinics", color: "#be123c", blocks: ["healthcare-nearby"] },
  { id: "parks", label: "Parks, playgrounds and libraries", color: "#0f766e", blocks: ["parks-nearby"] },
  { id: "environment", label: "Fire stations, cemeteries and industrial lots", color: "#7c3aed", blocks: ["environment-nearby"] },
] as const;

export type MapPlace = { category: string; name: string; meters: number; latitude: number; longitude: number; approximate: boolean };

/** Reuses the places of the loaded blocks. Places without a published position are not drawn. */
export function mapPlaces(loaded: Record<string, BlockEnvelope>): MapPlace[] {
  const out: MapPlace[] = [];
  for (const category of mapCategories) {
    for (const block of category.blocks) {
      const data = loaded[block]?.data as Amenities | null | undefined;
      for (const group of data?.groups ?? []) {
        for (const place of group.places) {
          if (place.latitude === undefined || place.longitude === undefined) continue;
          out.push({ category: category.id, name: place.name, meters: place.meters, latitude: place.latitude, longitude: place.longitude,
            approximate: group.id === "parks" || group.id === "playgrounds" });
        }
      }
    }
  }
  return out;
}

/** A circle as a closed ring of [longitude, latitude]; the radius is geodesic to about 0.5 %. */
export function circleRing(centre: MapPoint, radiusMeters: number, steps = 64): number[][] {
  const latitude = radiusMeters / 110_540;
  const longitude = radiusMeters / (111_320 * Math.cos((centre.latitude * Math.PI) / 180));
  return Array.from({ length: steps + 1 }, (_, index) => {
    const angle = (2 * Math.PI * (index % steps)) / steps;
    return [centre.longitude + longitude * Math.sin(angle), centre.latitude + latitude * Math.cos(angle)];
  });
}
