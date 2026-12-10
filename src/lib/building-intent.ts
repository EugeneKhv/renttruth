import { binId } from "./nyc-search.ts";

export type BuildingIntent = { kind: "review" | "residency"; bin: string };

export function readBuildingIntent({ review, residency }: { review?: unknown; residency?: unknown }): BuildingIntent | undefined {
  const kind = residency === undefined ? "review" : "residency";
  const value = kind === "review" ? review : residency;
  if (typeof value !== "string" || (kind === "residency" && review !== undefined)) return;
  const bin = binId(value);
  if (bin === value) return { kind, bin };
}

export function buildingIntentHref(path: "/sign-in" | "/sign-up" | "/verify-email" | "/forgot-password" | "/reset-password", intent?: BuildingIntent) {
  return intent ? path + "?" + new URLSearchParams({ [intent.kind]: intent.bin }) : path;
}

export function buildingIntentDestination(intent: BuildingIntent) {
  return intent.kind === "review" ? "/account/reviews/" + intent.bin : "/account/verifications?bin=" + intent.bin;
}
