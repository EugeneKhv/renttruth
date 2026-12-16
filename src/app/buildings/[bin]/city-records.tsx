import { readCachedBlock } from "@/lib/server/city-data/runtime";
import { amenityBlocks, buildingInfoBlocks, environmentBlocks } from "@/lib/amenity-blocks";
import { readMapConfig } from "@/lib/map-config";
import { CityRecordsPanel } from "./city-records-panel";

export const recordBlocks = [
  "dob-violations", "dob-complaints", "hpd-vacate-orders", "nyc311-lot-requests", "dohmh-rodents", "hpd-bedbugs", "nypd-neighborhood-crime",
] as const;
export const cityRecordBlocks = [...recordBlocks, ...amenityBlocks, ...buildingInfoBlocks, ...environmentBlocks] as const;

/** Server-renders only what is already cached; no source is called while the page loads. */
export async function CityRecords({ bin, coordinates }: { bin: string; coordinates: { latitude: number; longitude: number } | null }) {
  const outcomes = await Promise.all(cityRecordBlocks.map(block => readCachedBlock(bin, block)));
  const slots = Object.fromEntries(cityRecordBlocks.map((block, index) => {
    const outcome = outcomes[index];
    if (outcome.kind === "error" && outcome.error === "not_found") return [block, null]; // not enabled
    return [block, { initial: outcome.kind === "envelope" ? outcome.envelope : null }];
  }));
  return <CityRecordsPanel bin={bin} slots={slots} coordinates={coordinates} map={readMapConfig(process.env)} />;
}
