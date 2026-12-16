// Stage 7, "Building Information": characteristics, HPD registration, energy reporting and recent permits.
// Facts and counts only. No owner is named, no free text of a record (permit descriptions, contact names of people)
// is kept, and nothing says that a building or an apartment is rent stabilized.
import { bblId, binId } from "../../nyc-search.ts";
import { hpdBuildingsDataset, registerQuery, registerSharing } from "./hpd-register.ts";
import type { AdapterResult, BlockAdapter, BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import { createAmenityQuery, number as strictNumber, placeName, short, type AmenityDependencies } from "./amenities-common.ts";

/** Published numbers are sometimes text such as "Not Available": that is an unknown value, not a broken source. */
function number(value: unknown): number | null {
  try { return strictNumber(value); } catch { return null; }
}

const nyc = { sourceId: "nyc-open-data", host: "data.cityofnewyork.us" } as const;

export const plutoDataset = "64uk-42ks";
export { hpdBuildingsDataset };
export const hpdRegistrationsDataset = "tesw-yqqr";
export const hpdContactsDataset = "feu5-w2e2";
export const energyDataset = "5zyy-y8am";
export const permitsDataset = "rbx6-tga4";

/** The tax lot of the building: the catalog's PLUTO lot first. */
const lotOf = (building: BuildingContext) => bblId(building.mapPlutoBbl) ?? bblId(building.baseBbl);
const bbl = (value: unknown) => {
  const text = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
  return bblId(/^\d{10}(?:\.0+)?$/.test(text) ? text.slice(0, 10) : null);
};
const year = (value: unknown, now: number) => {
  const n = number(value);
  return n !== null && Number.isInteger(n) && n >= 1600 && n <= new Date(now).getUTCFullYear() + 1 ? n : null;
};
const isoDate = (value: unknown) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);

/**
 * HPD can hold several records for one BIN (a demolished and a rebuilt building, for example). Only the one active record is
 * used; with none or several active records nothing is picked, so a wrong record is never shown as the building's.
 */
function activeRecord(rows: Record<string, unknown>[], bin: string) {
  const own = rows.filter(row => String(row.bin) === bin);
  const active = own.filter(row => row.recordstatus === "Active");
  return { row: active.length === 1 ? active[0] : null, ambiguous: active.length > 1 || (own.length > 0 && active.length === 0) };
}

/** Rows may fail one by one; the block is partial, not failed, when only some of its sources answer. */
async function settle<Item>(work: Array<Promise<Item>>, signal: AbortSignal) {
  const results = await Promise.allSettled(work);
  if (signal.aborted) throw new SourceError("aborted");
  const failed = results.filter(result => result.status === "rejected");
  if (failed.length === results.length) throw (failed[0] as PromiseRejectedResult).reason;
  return results.map(result => (result.status === "fulfilled" ? result.value : null));
}

const done = <Data,>(data: Data, recordCount: number, complete: boolean, query: ReturnType<typeof createAmenityQuery>) => ({
  kind: "data" as const, data, recordCount, complete, sourceUpdatedAt: query.sourceUpdatedAt(), from: null, to: null,
});

// ------------------------------------------------------------ characteristics

export type LotFacts = {
  bbl: string; yearBuilt: number | null; alteredYears: number[]; floors: number | null; residentialUnits: number | null;
  totalUnits: number | null; buildingsOnLot: number | null; buildingClass: string | null; historicDistrict: string | null;
};
export type HpdBuildingFacts2 = { stories: number | null; classAUnits: number | null; classBUnits: number | null; dobClass: string | null };
export type BuildingCharacteristics = {
  /** The tax lot (PLUTO): it can hold several buildings, so these are not facts of one building. */
  lot: LotFacts | null;
  /** The building itself (HPD, by BIN); only multiple dwellings are in it. */
  building: HpdBuildingFacts2 | null;
  /** Sources that did not answer. */
  unavailable: string[];
};

export function createCharacteristicsAdapter(dependencies: AmenityDependencies): BlockAdapter<BuildingCharacteristics> {
  const now = dependencies.now ?? Date.now;
  return {
    subjectKey: building => { const bin = binId(building.bin); return bin ? `${bin}:${lotOf(building) ?? ""}` : null; },
    async load(building, signal): Promise<AdapterResult<BuildingCharacteristics>> {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const lot = lotOf(building);
      const query = createAmenityQuery(dependencies, signal);
      const [plutoRows, hpdRows] = await settle([
        lot ? query.rows({ ...nyc, dataset: plutoDataset, maxRows: 2, nearest: true, query: {
          select: "bbl,yearbuilt,yearalter1,yearalter2,numfloors,unitsres,unitstotal,numbldgs,bldgclass,histdist", where: `bbl='${lot}'`, order: "bbl" } }) : Promise.resolve(Object.assign([] as Record<string, unknown>[], { truncated: false })),
        query.rows({ ...nyc, dataset: hpdBuildingsDataset, maxRows: 5, nearest: true, query: registerQuery(bin), ...registerSharing }),
      ], signal);
      const unavailable = [plutoRows === null && "Tax lot (PLUTO)", hpdRows === null && "HPD building"].filter((item): item is string => Boolean(item));
      let facts: LotFacts | null = null;
      const pluto = (plutoRows ?? []).filter(row => bbl(row.bbl) === lot);
      if (pluto.length > 1) throw new SourceError("schema");
      if (pluto[0]) {
        const row = pluto[0];
        const floors = number(row.numfloors);
        const altered = [year(row.yearalter1, now()), year(row.yearalter2, now())].filter((value): value is number => value !== null);
        facts = {
          bbl: lot!, yearBuilt: year(row.yearbuilt, now()), alteredYears: [...new Set(altered)].sort((a, b) => a - b),
          floors: floors !== null && floors > 0 && floors < 200 ? Math.round(floors * 10) / 10 : null,
          residentialUnits: nonNegative(row.unitsres), totalUnits: nonNegative(row.unitstotal), buildingsOnLot: nonNegative(row.numbldgs),
          buildingClass: short(row.bldgclass, 4), historicDistrict: placeName(row.histdist),
        };
      }
      const hpd = activeRecord(hpdRows ?? [], bin);
      if (hpd.ambiguous) unavailable.push("HPD building (no single active record)");
      const building2: HpdBuildingFacts2 | null = hpd.row ? {
        stories: nonNegative(hpd.row.legalstories), classAUnits: nonNegative(hpd.row.legalclassa), classBUnits: nonNegative(hpd.row.legalclassb),
        dobClass: short(hpd.row.dobbuildingclass, 60),
      } : null;
      return done({ lot: facts, building: building2, unavailable } satisfies BuildingCharacteristics, (facts ? 1 : 0) + (building2 ? 1 : 0), query.complete() && !unavailable.length, query);
    },
  };
}
function nonNegative(value: unknown) {
  const n = number(value);
  return n !== null && Number.isInteger(n) && n >= 0 && n < 100_000 ? n : null;
}

// ------------------------------------------------------------ registration

/** A program name as HPD publishes it (for example PVT or "M-L (NRF CITY)"); anything else is dropped. */
const program = (value: unknown) => { const text = short(value, 40); return text && /^[A-Za-z0-9 ()/&.,-]{1,40}$/.test(text) ? text : null; };

export type HpdRegistration = {
  registered: boolean;
  lastRegistered: string | null;
  validUntil: string | null;
  /** HPD management program code as published (for example PVT, a privately managed building). */
  managementProgram: string | null;
  recordStatus: string | null;
  /** Businesses registered as the building's managing agent; people are never listed. */
  agents: string[];
  /** Agent names that were not published because they are not clearly the name of a legal entity. */
  agentsWithheld: number;
  unavailable: string[];
};

/**
 * A conservative filter, not a guarantee. A name is published only when it ends with a legal-form suffix (LLC, INC, CORP,
 * LTD, LP, LLP, ...). The suffix says the name is presented as a company; it does NOT prove that the text holds no personal
 * data (a company may carry its owner's name). Words like REALTY or MANAGEMENT prove nothing at all, and the source has no
 * field that tells people from companies, so a name without a suffix is withheld, not guessed. This is the second layer after
 * the source rule (type Agent, no first or last name); neither layer is relied on alone, and the remaining risk is documented.
 */
export const legalEntitySuffix = /(?:^|[\s,])(?:L\.?L\.?C|L\.?L\.?L\.?P|L\.?L\.?P|L\.?P|P\.?L\.?L\.?C|INC|INCORPORATED|CORP|CORPORATION|LTD|LIMITED)\.?$/i;

export function createRegistrationAdapter(dependencies: AmenityDependencies): BlockAdapter<HpdRegistration> {
  return {
    subjectKey: building => binId(building.bin),
    async load(building, signal): Promise<AdapterResult<HpdRegistration>> {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const query = createAmenityQuery(dependencies, signal);
      const [registrations, buildings] = await settle([
        query.rows({ ...nyc, dataset: hpdRegistrationsDataset, maxRows: 5, nearest: true, query: {
          select: "registrationid,bin,lastregistrationdate,registrationenddate", where: `bin='${bin}'`, order: "registrationenddate DESC" } }),
        query.rows({ ...nyc, dataset: hpdBuildingsDataset, maxRows: 5, nearest: true, query: registerQuery(bin), ...registerSharing }),
      ], signal);
      const unavailable = [registrations === null && "HPD registrations", buildings === null && "HPD buildings"].filter((item): item is string => Boolean(item));
      const registration = (registrations ?? []).find(row => String(row.bin) === bin) ?? null;
      const id = registration && /^\d{1,9}$/.test(String(registration.registrationid)) ? String(registration.registrationid) : null;
      const agents: string[] = [];
      let agentsWithheld = 0;
      if (id) {
        try {
          // Type Agent with a company name; rows that carry a person's name are not read.
          const contacts = await query.rows({ ...nyc, dataset: hpdContactsDataset, maxRows: 20, nearest: true, query: {
            select: "registrationid,type,corporationname,firstname,lastname",
            where: `registrationid='${id}' AND type='Agent' AND corporationname IS NOT NULL AND firstname IS NULL AND lastname IS NULL`, order: "registrationcontactid" } });
          for (const row of contacts) {
            // Checked again here: only an Agent record of this registration with no person's name on it.
            const isBusiness = String(row.registrationid) === id && row.type === "Agent" && !row.firstname && !row.lastname;
            const name = isBusiness ? placeName(row.corporationname) : null;
            if (!name) continue;
            if (!legalEntitySuffix.test(name.trim())) { agentsWithheld += 1; continue; }
            if (!agents.includes(name) && agents.length < 3) agents.push(name);
          }
        } catch (error) {
          if (signal.aborted) throw error;
          unavailable.push("HPD registration contacts");
        }
      }
      const current = activeRecord(buildings ?? [], bin);
      if (current.ambiguous) unavailable.push("HPD building (no single active record)");
      const facts = current.row;
      const data: HpdRegistration = {
        registered: registration !== null,
        lastRegistered: registration ? isoDate(registration.lastregistrationdate) : null,
        validUntil: registration ? isoDate(registration.registrationenddate) : null,
        managementProgram: facts ? program(facts.managementprogram) : null,
        recordStatus: facts ? short(facts.recordstatus, 30) : null,
        agents, agentsWithheld, unavailable,
      };
      return done(data, (registration ? 1 : 0) + agents.length, query.complete() && !unavailable.length, query);
    },
  };
}

// ------------------------------------------------------------ energy

export type EnergyProperty = {
  propertyType: string | null; yearBuilt: number | null; buildings: number | null;
  /** Newest report first. Scores and EUI as reported by the owner (Local Law 84), unverified. */
  reports: Array<{ year: number; energyStarScore: number | null; siteEui: number | null }>;
};
export type BuildingEnergy = { properties: EnergyProperty[]; bbl: string };

export function createEnergyAdapter(dependencies: AmenityDependencies): BlockAdapter<BuildingEnergy> {
  const now = dependencies.now ?? Date.now;
  return {
    subjectKey: building => lotOf(building),
    async load(building, signal): Promise<AdapterResult<BuildingEnergy>> {
      const lot = lotOf(building);
      if (!lot) return { kind: "not_applicable", reason: "no_identifier" };
      const query = createAmenityQuery(dependencies, signal);
      const rows = await query.rows({ ...nyc, dataset: energyDataset, maxRows: 60, query: {
        select: "report_year,property_id,nyc_borough_block_and_lot,primary_property_type,year_built,number_of_buildings,energy_star_score,site_eui_kbtu_ft",
        where: `nyc_borough_block_and_lot='${lot}'`, order: "report_year DESC" } });
      const byProperty = new Map<string, EnergyProperty>();
      for (const row of rows) {
        const property = short(row.property_id, 12);
        const reported = number(row.report_year);
        if (!property || reported === null || !Number.isInteger(reported) || reported < 2020 || reported > new Date(now()).getUTCFullYear() + 1 || bbl(row.nyc_borough_block_and_lot) !== lot) continue;
        const found = byProperty.get(property) ?? { propertyType: short(row.primary_property_type, 60), yearBuilt: year(row.year_built, now()), buildings: nonNegative(row.number_of_buildings), reports: [] };
        const score = number(row.energy_star_score);
        const eui = number(row.site_eui_kbtu_ft);
        found.reports.push({ year: reported, energyStarScore: score !== null && score >= 1 && score <= 100 ? score : null, siteEui: eui !== null && eui > 0 && eui < 5_000 ? Math.round(eui * 10) / 10 : null });
        byProperty.set(property, found);
      }
      const properties = [...byProperty.values()].slice(0, 5).map(item => ({ ...item, reports: item.reports.sort((a, b) => b.year - a.year).slice(0, 4) }));
      return done({ properties, bbl: lot } satisfies BuildingEnergy, properties.length, query.complete(), query);
    },
  };
}

// ------------------------------------------------------------ permits

export type PermitSummary = {
  /** Permits issued in this period (DOB NOW only; older filings are in a different system). */
  since: string;
  total: number;
  notSignedOff: number;
  latestIssued: string | null;
  byWorkType: Array<{ type: string; count: number }>;
};

export function createPermitsAdapter(dependencies: AmenityDependencies): BlockAdapter<PermitSummary> {
  const now = dependencies.now ?? Date.now;
  return {
    subjectKey: building => binId(building.bin),
    async load(building, signal): Promise<AdapterResult<PermitSummary>> {
      const bin = binId(building.bin);
      if (!bin) return { kind: "not_applicable", reason: "no_identifier" };
      const today = new Date(now());
      const since = new Date(Date.UTC(today.getUTCFullYear() - 3, today.getUTCMonth(), today.getUTCDate())).toISOString().slice(0, 10);
      const query = createAmenityQuery(dependencies, signal);
      const rows = await query.rows({ ...nyc, dataset: permitsDataset, maxRows: 60, query: {
        select: "work_type,permit_status,count(1) AS n,max(issued_date) AS latest",
        where: `bin='${bin}' AND issued_date>='${since}T00:00:00.000'`, group: "work_type,permit_status" } });
      const types = new Map<string, number>();
      let total = 0;
      let notSignedOff = 0;
      let latest: string | null = null;
      for (const row of rows) {
        const n = nonNegative(row.n);
        const type = short(row.work_type, 40);
        if (n === null || !type || !/^[A-Za-z0-9 &/,.()'-]{1,40}$/.test(type)) continue;
        total += n;
        if (row.permit_status === "Permit Issued") notSignedOff += n;
        types.set(type, (types.get(type) ?? 0) + n);
        const issued = isoDate(row.latest);
        if (issued && (!latest || issued > latest)) latest = issued;
      }
      const byWorkType = [...types].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)).slice(0, 12);
      return done({ since, total, notSignedOff, latestIssued: latest, byWorkType } satisfies PermitSummary, total, query.complete(), query);
    },
  };
}


