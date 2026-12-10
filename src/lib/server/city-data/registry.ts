// Allow-list of external sources and public blocks. Nothing outside it can be requested.
import { binId } from "../../nyc-search.ts";
import type { BlockDefinition, BlockSource } from "./contract.ts";
import { SourceError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import { createSocrataAdapter, optionalCount, optionalText } from "./socrata.ts";

/**
 * "confirmed": the terms allow storing copies. "assumed": no restriction was found.
 * "unverified": terms not reviewed. Only "confirmed" sources are cached by default;
 * the others need an explicit decision in the configuration.
 */
export type CachePermission = "confirmed" | "assumed" | "unverified";

export const sourcePolicies: Record<string, { publisher: string; cache: CachePermission }> = {
  "nyc-open-data": { publisher: "NYC Open Data", cache: "assumed" },
  "ny-open-data": { publisher: "Open NY", cache: "confirmed" },
  "ny-health-data": { publisher: "Health Data NY", cache: "assumed" },
  "fema-nfhl": { publisher: "FEMA National Flood Hazard Layer", cache: "unverified" },
};

const hour = 60 * 60_000;
const day = 24 * hour;

function source(id: string, datasets: BlockSource["datasets"]): BlockSource {
  return { id, publisher: sourcePolicies[id].publisher, datasets };
}

export type HpdBuildingFacts = {
  records: Array<{
    stories: number | null;
    classAUnits: number | null;
    classBUnits: number | null;
    buildingClass: string | null;
    managementProgram: string | null;
    lifecycle: string | null;
    recordStatus: string | null;
  }>;
};

export function createBlockRegistry(dependencies: { gateway: Gateway; appToken?: string }) {
  // Pilot block that proves the pipeline. It contains no personal information.
  const hpdBuildingFacts: BlockDefinition<HpdBuildingFacts> = {
    id: "hpd-building-facts",
    version: 1,
    scope: "building",
    source: source("nyc-open-data", [{
      id: "kj4p-ruqc",
      label: "HPD Buildings Subject to HPD Jurisdiction",
      url: "https://data.cityofnewyork.us/d/kj4p-ruqc",
    }]),
    freshMs: 12 * hour,
    staleMs: 7 * day,
    adapter: createSocrataAdapter({
      sourceId: "nyc-open-data",
      host: "data.cityofnewyork.us",
      dataset: "kj4p-ruqc",
      maxRows: 10,
      subjectKey: building => binId(building.bin),
      query: bin => ({
        select: "bin,legalstories,legalclassa,legalclassb,dobbuildingclass,managementprogram,lifecycle,recordstatus",
        where: `bin='${bin}'`,
      }),
      parseRow: (value, bin) => {
        if (value.bin !== bin) throw new SourceError("schema");
        return {
          stories: optionalCount(value.legalstories),
          classAUnits: optionalCount(value.legalclassa),
          classBUnits: optionalCount(value.legalclassb),
          buildingClass: optionalText(value.dobbuildingclass),
          managementProgram: optionalText(value.managementprogram),
          lifecycle: optionalText(value.lifecycle),
          recordStatus: optionalText(value.recordstatus),
        };
      },
      summarize: records => ({ records }),
    }, dependencies),
  };

  return new Map<string, BlockDefinition>([[hpdBuildingFacts.id, hpdBuildingFacts]]);
}
