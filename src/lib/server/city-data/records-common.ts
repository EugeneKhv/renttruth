// Helpers of the stage 4 blocks (DOB, 311, DOHMH, HPD vacate and bedbug records).
// Like the HPD blocks they return codes, counts and dates only, never source text.
import { bblId } from "../../nyc-search.ts";
import type { BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import { date } from "./hpd-common.ts";

/** Tax lots the catalog knows for the building. Empty: nothing to compare with. */
export function knownBbls(building: BuildingContext): Set<string> {
  return new Set([building.baseBbl, building.mapPlutoBbl].filter((value): value is string => Boolean(value)));
}

/** True when the record's tax lot is the catalog's (or the catalog has none to compare). */
export function onKnownLot(known: Set<string>, lot: string | null) {
  return !known.size || (lot !== null && known.has(lot));
}

/** Borough, block and lot as published by DOB (block and lot are zero padded text of varying width). */
export function lotOf(boro: unknown, block: unknown, lot: unknown): string | null {
  if (![boro, block, lot].every(part => typeof part === "string" && /^\d{1,5}$/.test(part))) return null;
  // BIS pads the lot to five digits, ECB to four; the value is what matters.
  const blockNumber = Number(block);
  const lotNumber = Number(lot);
  if (blockNumber > 99_999 || lotNumber > 9_999) return null;
  return bblId(`${boro}${String(blockNumber).padStart(5, "0")}${String(lotNumber).padStart(4, "0")}`);
}

/**
 * A published category name (status, type, reason). The source text is kept only when it looks like
 * a short label; anything else becomes "Other", so free text can never pass through.
 */
export function label(value: unknown): string {
  if (typeof value !== "string") return "Not stated";
  const text = value.split(/\s{2,}/)[0].trim();
  if (!text) return "Not stated";
  return /^[A-Za-z0-9 &/,.()%*+'-]{1,60}$/.test(text) ? text : "Other";
}

/** YYYYMMDD (DOB text dates) to YYYY-MM-DD. */
export function compactDate(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  if (/^\d{8}$/.test(value)) {
    const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
    return /^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/.test(iso) ? iso : null;
  }
  return date(value);
}

export const withoutDashes = (isoDate: string) => isoDate.replaceAll("-", "");

export function keepOldest(current: string | null, candidate: string | null) {
  return candidate && (!current || candidate < current) ? candidate : current;
}

export function keepNewest(current: string | null, candidate: string | null) {
  return candidate && (!current || candidate > current) ? candidate : current;
}

export function year(value: unknown): number {
  if (typeof value !== "string" || !/^(?:19|20)\d{2}$/.test(value)) throw new SourceError("schema");
  return Number(value);
}
