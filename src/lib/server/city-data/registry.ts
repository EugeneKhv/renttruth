// Allow-list of external sources and public blocks. Nothing outside it can be requested.
import { binId } from "../../nyc-search.ts";
import type { BlockDefinition, BlockSource } from "./contract.ts";
import { SourceError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import { createDobComplaintsAdapter, type DobComplaints } from "./dob-complaints.ts";
import { createDobViolationsAdapter, type DobViolations } from "./dob-violations.ts";
import { createDohmhRodentsAdapter, type RodentInspections } from "./dohmh-rodents.ts";
import { createNypdCrimeAdapter, crimeCurrentDataset, crimeHistoricDataset, crimeRadiusMeters, type NypdNeighborhoodCrime } from "./nypd-crime.ts";
import { createHpdBedbugsAdapter, type HpdBedbugs } from "./hpd-bedbugs.ts";
import { createHpdVacateAdapter, type HpdVacateOrders } from "./hpd-vacate.ts";
import { createNyc311Adapter, type Nyc311 } from "./nyc311.ts";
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

  // Stage 4 blocks. None has a cacheBasis: their sources are not cached unless the operator decides so.
  const aggregates = "Counts grouped by the source API; no individual records, unit numbers or free text are stored.";
  const dataset = (id: string, label: string) => ({ id, label, url: `https://data.cityofnewyork.us/d/${id}` });
  const stage4 = { freshMs: 12 * hour, staleMs: 7 * day, scope: "building" as const, version: 1 };
  const dobViolations: BlockDefinition<DobViolations> = {
    ...stage4, id: "dob-violations",
    source: source("nyc-open-data", [
      dataset("3h2n-5cm9", "DOB Violations (Department of Buildings)"),
      dataset("6bgk-3dad", "DOB ECB Violations (Department of Buildings, OATH/ECB)"),
      dataset("855j-jady", "DOB Safety Violations (Department of Buildings)"),
    ], aggregates),
    adapter: createDobViolationsAdapter(dependencies),
  };
  const dobComplaints: BlockDefinition<DobComplaints> = {
    ...stage4, id: "dob-complaints",
    source: source("nyc-open-data", [dataset("eabe-havv", "DOB Complaints Received (Department of Buildings)")], aggregates),
    adapter: createDobComplaintsAdapter(dependencies),
  };
  const hpdVacate: BlockDefinition<HpdVacateOrders> = {
    ...stage4, id: "hpd-vacate-orders",
    source: source("nyc-open-data", [dataset("tb8q-a3ar", "Order to Repair/Vacate Orders (HPD)")]),
    adapter: createHpdVacateAdapter(dependencies),
  };
  const nyc311: BlockDefinition<Nyc311> = {
    ...stage4, id: "nyc311-lot-requests", scope: "lot",
    source: source("nyc-open-data", [dataset("erm2-nwe9", "311 Service Requests from 2020 to Present (311)")], aggregates),
    adapter: createNyc311Adapter(dependencies),
  };
  const rodents: BlockDefinition<RodentInspections> = {
    ...stage4, id: "dohmh-rodents",
    source: source("nyc-open-data", [dataset("p937-wjvj", "Rodent Inspection (Department of Health and Mental Hygiene)")], aggregates),
    adapter: createDohmhRodentsAdapter(dependencies),
  };
  const bedbugs: BlockDefinition<HpdBedbugs> = {
    ...stage4, id: "hpd-bedbugs",
    source: source("nyc-open-data", [dataset("wz6d-d3jb", "Bedbug Reporting (HPD)"), buildingsDataset]),
    adapter: createHpdBedbugsAdapter(dependencies),
  };

  // Stage 5: neighbourhood statistics. Not cached (no cacheBasis); the radius and the period are fixed in the adapter.
  const nypdCrime: BlockDefinition<NypdNeighborhoodCrime> = {
    ...stage4, id: "nypd-neighborhood-crime", scope: "neighborhood", freshMs: 6 * hour,
    source: source("nyc-open-data", [
      dataset(crimeHistoricDataset, "NYPD Complaint Data Historic (NYPD)"),
      dataset(crimeCurrentDataset, "NYPD Complaint Data Current (Year To Date) (NYPD)"),
    ], `Complaints counted by the source API within ${crimeRadiusMeters} m of the building, per offense category and published only as ranges of ten; no exact counts, totals, locations or case details are kept.`),
    adapter: createNypdCrimeAdapter(dependencies),
  };

  return new Map<string, BlockDefinition>(
    [hpdBuildingFacts, hpdViolations, hpdComplaints, dobViolations, dobComplaints, hpdVacate, nyc311, rodents, bedbugs, nypdCrime].map(block => [block.id, block as BlockDefinition]));
}
