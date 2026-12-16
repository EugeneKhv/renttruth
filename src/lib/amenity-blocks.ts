/** Blocks of the "Neighborhood & Amenities" section. Plain data, shared by server and client code. */
export const amenityBlocks = ["transit-nearby", "parking-nearby", "schools-nearby", "childcare-nearby", "groceries-nearby", "healthcare-nearby", "parks-nearby"] as const;
/** Blocks of the "Building Information" section. */
export const buildingInfoBlocks = ["building-characteristics", "building-registration", "building-energy", "building-permits"] as const;
/** Blocks of the "Noise & Environmental Factors" section. */
export const environmentBlocks = ["environment-nearby", "flood-zone"] as const;
