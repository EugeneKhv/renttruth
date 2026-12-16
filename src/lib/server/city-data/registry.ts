// Allow-list of external sources and public blocks. Nothing outside it can be requested.
import { binId } from "../../nyc-search.ts";
import { registerQuery, registerSharing } from "./hpd-register.ts";
import type { BlockDefinition, BlockSource } from "./contract.ts";
import { SourceError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";
import { createDobComplaintsAdapter, type DobComplaints } from "./dob-complaints.ts";
import { createDobViolationsAdapter, type DobViolations } from "./dob-violations.ts";
import { createDohmhRodentsAdapter, type RodentInspections } from "./dohmh-rodents.ts";
import {
  createCharacteristicsAdapter, createEnergyAdapter, createPermitsAdapter, createRegistrationAdapter, energyDataset, hpdBuildingsDataset, hpdContactsDataset,
  hpdRegistrationsDataset, permitsDataset as dobNowPermits, plutoDataset as plutoLots, type BuildingCharacteristics, type BuildingEnergy, type HpdRegistration, type PermitSummary,
} from "./building-info.ts";
import {
  centerlineDataset, createEnvironmentAdapter, createFloodAdapter, femaLayer, plutoDataset as plutoIndustrial, railDataset, type Environment, type FloodZone,
} from "./environment.ts";
import { createTransitAdapter, busDataset, entranceDataset, subwayDataset } from "./amenities-transit.ts";
import { createChildcareAdapter, createSchoolsAdapter, facilitiesDataset, zoneDataset, type Schools } from "./amenities-education.ts";
import {
  athleticDataset, createGroceriesAdapter, createHealthcareAdapter, createParkingAdapter, createParksAdapter, foodDataset, healthDataset,
  metersDataset, parksDataset,
} from "./amenities-places.ts";
import type { Amenities } from "./amenities-common.ts";
import { createNypdCrimeAdapter, crimeCurrentDataset, crimeHistoricDataset, crimeRadiusMeters, type NypdNeighborhoodCrime } from "./nypd-crime.ts";
import { createHpdBedbugsAdapter, type HpdBedbugs } from "./hpd-bedbugs.ts";
import { createHpdVacateAdapter, type HpdVacateOrders } from "./hpd-vacate.ts";
import { createNyc311Adapter, type Nyc311 } from "./nyc311.ts";
import { createHpdComplaintsAdapter, type HpdComplaints } from "./hpd-complaints.ts";
import { createHpdViolationsAdapter, type HpdViolations } from "./hpd-violations.ts";
import { datasetReviewBasis } from "./dataset-reviews.ts";
import { createSocrataAdapter, optionalCount, optionalText, type SocrataTokens } from "./socrata.ts";

/**
 * "confirmed": the terms allow storing copies. "assumed": no restriction was found.
 * "unverified": terms not reviewed. Only "confirmed" sources are cached by default;
 * the others need an explicit decision in the configuration.
 */
export type CachePermission = "confirmed" | "assumed" | "unverified";

export const sourcePolicies: Record<string, { publisher: string; cache: CachePermission }> = {
  "nyc-open-data": { publisher: "NYC Open Data", cache: "assumed" },
  // Was "confirmed" (stage 6). The terms text could not be read again at stage 8.1 (docs/PRODUCTION_READINESS_AUDIT.md),
  // so nothing of Open NY is cached by default until the owner has read and recorded the terms (docs/CITY_DATA_ARCHITECTURE.md).
  "ny-open-data": { publisher: "Open NY", cache: "unverified" },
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

export function createBlockRegistry(dependencies: { gateway: Gateway; appTokens?: SocrataTokens; now?: () => number }) {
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
      query: registerQuery,
      ...registerSharing,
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

  // Stage 6: Neighborhood & Amenities. Names, addresses and straight-line distances only. Only blocks whose
  // source is "confirmed" (Open NY) are cached by default; the others follow the operator's decision.
  const places = "Nearest places by straight-line distance from the building; names, addresses and distances only, nothing else is kept.";
  const datasetOn = (host: string, id: string, label: string) => ({ id, label, url: `https://${host}/d/${id}` });
  const nyc = (id: string, label: string) => datasetOn("data.cityofnewyork.us", id, label);
  const openNy = (id: string, label: string) => datasetOn("data.ny.gov", id, label);
  const amenity = { version: 2, scope: "neighborhood" as const };
  const transit: BlockDefinition<Amenities> = {
    ...amenity, id: "transit-nearby", freshMs: 7 * day, staleMs: 30 * day, cacheBasis: datasetReviewBasis([subwayDataset, entranceDataset, busDataset]),
    source: source("ny-open-data", [
      openNy(subwayDataset, "MTA Subway Stations"), openNy(entranceDataset, "MTA Subway Entrances and Exits: 2024"), openNy(busDataset, "MTA Bus Stops"),
    ], places),
    adapter: createTransitAdapter(dependencies),
  };
  const parking: BlockDefinition<Amenities> = {
    ...amenity, id: "parking-nearby", freshMs: 24 * hour, staleMs: 7 * day,
    source: source("nyc-open-data", [nyc(metersDataset, "Parking Meters Locations and Status (DOT)")], places),
    adapter: createParkingAdapter(dependencies),
  };
  const schools: BlockDefinition<Schools> = {
    ...amenity, id: "schools-nearby", freshMs: 7 * day, staleMs: 30 * day,
    source: source("nyc-open-data", [
      nyc(facilitiesDataset, "Facilities Database (Department of City Planning)"), nyc(zoneDataset, "School Zones 2024-2025 (Elementary School), historical (DOE)"),
    ], places),
    adapter: createSchoolsAdapter(dependencies),
  };
  const childcare: BlockDefinition<Amenities> = {
    ...amenity, id: "childcare-nearby", freshMs: 7 * day, staleMs: 30 * day,
    source: source("nyc-open-data", [nyc(facilitiesDataset, "Facilities Database (Department of City Planning)")], places),
    adapter: createChildcareAdapter(dependencies),
  };
  const groceries: BlockDefinition<Amenities> = {
    ...amenity, id: "groceries-nearby", freshMs: 7 * day, staleMs: 30 * day, cacheBasis: datasetReviewBasis([foodDataset]),
    source: source("ny-open-data", [openNy(foodDataset, "Retail Food Stores (NYS Department of Agriculture and Markets)")], places),
    adapter: createGroceriesAdapter(dependencies),
  };
  const healthcare: BlockDefinition<Amenities> = {
    ...amenity, id: "healthcare-nearby", freshMs: 7 * day, staleMs: 30 * day,
    source: source("ny-health-data", [datasetOn("health.data.ny.gov", healthDataset, "Health Facility General Information (NYS Department of Health)")], places),
    adapter: createHealthcareAdapter(dependencies),
  };
  const parks: BlockDefinition<Amenities> = {
    ...amenity, id: "parks-nearby", freshMs: 7 * day, staleMs: 30 * day,
    source: source("nyc-open-data", [
      nyc(parksDataset, "Parks Properties (NYC Parks)"), nyc(athleticDataset, "Athletic Facilities (NYC Parks)"),
      nyc(facilitiesDataset, "Facilities Database (Department of City Planning)"),
    ], places),
    adapter: createParksAdapter(dependencies),
  };

  // Stage 7: building information and environmental factors. Facts, counts and distances only; nothing is cached by default.
  const facts = "Facts and counts of the building and its tax lot; no owner, contact person or free text of a record is kept.";
  const building = { version: 1, scope: "building" as const };
  const characteristics: BlockDefinition<BuildingCharacteristics> = {
    ...building, id: "building-characteristics", freshMs: 7 * day, staleMs: 30 * day,
    source: source("nyc-open-data", [nyc(plutoLots, "Primary Land Use Tax Lot Output (PLUTO) (Department of City Planning)"), nyc(hpdBuildingsDataset, "HPD Buildings Subject to HPD Jurisdiction")], facts),
    adapter: createCharacteristicsAdapter(dependencies),
  };
  const registration: BlockDefinition<HpdRegistration> = {
    ...building, id: "building-registration", freshMs: 24 * hour, staleMs: 7 * day,
    source: source("nyc-open-data", [nyc(hpdRegistrationsDataset, "Multiple Dwelling Registrations (HPD)"), nyc(hpdBuildingsDataset, "HPD Buildings Subject to HPD Jurisdiction"), nyc(hpdContactsDataset, "Registration Contacts (HPD)")],
      "Registration dates, the HPD management program code and the names of businesses registered as managing agent; people and owners are never read or shown."),
    adapter: createRegistrationAdapter(dependencies),
  };
  const energy: BlockDefinition<BuildingEnergy> = {
    ...building, id: "building-energy", scope: "lot", freshMs: 7 * day, staleMs: 30 * day,
    source: source("nyc-open-data", [nyc(energyDataset, "NYC Building Energy and Water Data Disclosure for Local Law 84 (2022-Present)")], "Owner-reported energy figures of the tax lot, newest reports first."),
    adapter: createEnergyAdapter(dependencies),
  };
  const permitSummary: BlockDefinition<PermitSummary> = {
    ...building, id: "building-permits", freshMs: 24 * hour, staleMs: 7 * day,
    source: source("nyc-open-data", [nyc(dobNowPermits, "DOB NOW: Build - Approved Permits")], "Counts of permits by type for the last three years; descriptions, applicants and owners are not kept."),
    adapter: createPermitsAdapter(dependencies),
  };
  const near = "Nearest mapped features by straight-line distance; names, types and distances only. Nearness does not mean noise or danger.";
  const environment: BlockDefinition<Environment> = {
    ...amenity, id: "environment-nearby", freshMs: 24 * hour, staleMs: 7 * day,
    source: source("nyc-open-data", [
      nyc(centerlineDataset, "Centerline (Department of Information Technology and Telecommunications)"), nyc(railDataset, "NYC Planimetric Database: Railroad Line"),
      nyc(facilitiesDataset, "Facilities Database (Department of City Planning)"), nyc(plutoIndustrial, "Primary Land Use Tax Lot Output (PLUTO)"), nyc(dobNowPermits, "DOB NOW: Build - Approved Permits"),
    ], near),
    adapter: createEnvironmentAdapter(dependencies),
  };
  const flood: BlockDefinition<FloodZone> = {
    ...amenity, id: "flood-zone", freshMs: 7 * day, staleMs: 30 * day,
    source: source("fema-nfhl", [{ id: "NFHL-28", label: "FEMA National Flood Hazard Layer: Flood Hazard Zones", url: femaLayer.replace("/query", "") }], "The flood zone code of the map polygon that contains the building's point."),
    adapter: createFloodAdapter(dependencies),
  };

  return new Map<string, BlockDefinition>(
    [hpdBuildingFacts, hpdViolations, hpdComplaints, dobViolations, dobComplaints, hpdVacate, nyc311, rodents, bedbugs, nypdCrime, transit, parking, schools, childcare, groceries, healthcare, parks,
      characteristics, registration, energy, permitSummary, environment, flood].map(block => [block.id, block as BlockDefinition]));
}
