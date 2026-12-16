// Allow-list of external sources and public blocks. Nothing outside it can be requested.
import { binId } from "../../nyc-search.ts";
import type { BlockDefinition, BlockSource } from "./contract.ts";
import { SourceError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import { createHpdComplaintsAdapter, type HpdComplaints } from "./hpd-complaints.ts";
import { createHpdViolationsAdapter, type HpdViolations } from "./hpd-violations.ts";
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

/**
 * Owner decision of 2026-12-15: de-identified aggregates of the verified HPD datasets
 * (kj4p-ruqc, wvxf-dwi5, ygpa-z7cr) may be cached. It is not extended to other sources or blocks.
 */
export const hpdAggregateCacheBasis = "hpd-aggregates-2026-12-15";
const hpdAggregation = "Counts grouped by the source API; no individual records, unit numbers or free text are stored.";

const hour = 60 * 60_000;
const day = 24 * hour;

function source(id: string, datasets: BlockSource["datasets"], aggregation?: string): BlockSource {
  return { id, publisher: sourcePolicies[id].publisher, datasets, ...(aggregation ? { aggregation } : {}) };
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

export function createBlockRegistry(dependencies: { gateway: Gateway; appToken?: string; now?: () => number }) {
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

  const buildingsDataset = {
    id: "kj4p-ruqc",
    label: "HPD Buildings",
    url: "https://data.cityofnewyork.us/d/kj4p-ruqc",
  };
  const hpdViolations: BlockDefinition<HpdViolations> = {
    id: "hpd-violations",
    version: 1,
    scope: "building",
    source: source("nyc-open-data", [{
      id: "wvxf-dwi5",
      label: "HPD Housing Maintenance Code Violations",
      url: "https://data.cityofnewyork.us/d/wvxf-dwi5",
    }, buildingsDataset], hpdAggregation),
    freshMs: 24 * hour,
    staleMs: 7 * day,
    cacheBasis: hpdAggregateCacheBasis,
    adapter: createHpdViolationsAdapter(dependencies),
  };
  const hpdComplaints: BlockDefinition<HpdComplaints> = {
    id: "hpd-complaints",
    version: 1,
    scope: "building",
    source: source("nyc-open-data", [{
      id: "ygpa-z7cr",
      label: "HPD Complaints and Problems",
      url: "https://data.cityofnewyork.us/d/ygpa-z7cr",
    }, buildingsDataset], hpdAggregation),
    freshMs: 24 * hour,
    staleMs: 7 * day,
    cacheBasis: hpdAggregateCacheBasis,
    adapter: createHpdComplaintsAdapter(dependencies),
  };

  return new Map<string, BlockDefinition>(
    [hpdBuildingFacts, hpdViolations, hpdComplaints].map(block => [block.id, block as BlockDefinition]));
}
