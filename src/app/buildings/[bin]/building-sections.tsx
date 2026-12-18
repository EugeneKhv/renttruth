"use client";

import type { ReactNode } from "react";
import type { LoadQueue } from "@/lib/load-queue";
import type { BuildingCharacteristics, BuildingEnergy, HpdRegistration, PermitSummary } from "@/lib/server/city-data/building-info";
import type { BlockEnvelope } from "@/lib/server/city-data/contract";
import type { Environment, FloodZone } from "@/lib/server/city-data/environment";
import { limits, noLocation, PlaceList } from "./amenities-panel";
import { LoadSection } from "./city-section";
import { day, number } from "./housing-panel";

type Slot = { initial: BlockEnvelope | null } | null;
type Report = (block: string, envelope: BlockEnvelope) => void;

const unknown = <span className="text-muted">Not stated</span>;
const value = (item: ReactNode | null | undefined) => item === null || item === undefined || item === "" ? unknown : item;

function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return <dl className="mt-2 grid gap-x-6 gap-y-2 sm:grid-cols-2">
    {rows.map(([term, detail]) => <div key={term}><dt className="text-sm text-muted">{term}</dt><dd className="font-semibold wrap-anywhere">{value(detail)}</dd></div>)}
  </dl>;
}


function Characteristics({ data }: { data: BuildingCharacteristics }) {
  const { lot, building } = data;
  return <>
    {data.unavailable.length > 0 && <p className="mt-2 ui-notice">Not available right now: {data.unavailable.join(", ")}.</p>}
    {lot && <>
      <h5 className="mt-3 font-semibold">Tax lot {lot.bbl}</h5>
      {lot.buildingsOnLot !== null && lot.buildingsOnLot > 1
        ? <p className="mt-1 ui-notice">This tax lot holds {lot.buildingsOnLot} buildings. The figures below describe the lot as a whole and may not apply to this building: the year built, the floors and the units can belong to another building on the lot. Only the HPD record further down is for this building.</p>
        : <p className="text-sm text-muted">Figures of the tax lot. A lot can hold several buildings; this one is recorded with {lot.buildingsOnLot ?? "an unknown number of"} building{lot.buildingsOnLot === 1 ? "" : "s"}.</p>}
      <Facts rows={[
        ["Year built (tax lot record)", lot.yearBuilt], ["Floors (tax lot record)", lot.floors],
        ["Residential units (whole lot)", lot.residentialUnits !== null ? number(lot.residentialUnits) : null], ["Units in total (whole lot)", lot.totalUnits !== null ? number(lot.totalUnits) : null],
        ["Building class (city tax record)", lot.buildingClass], ["Major alterations recorded", lot.alteredYears.length ? lot.alteredYears.join(", ") : "None recorded"],
        ["Historic district", lot.historicDistrict ?? "None recorded"],
      ]} />
    </>}
    {building && <>
      <h5 className="mt-4 font-semibold">This building (HPD record)</h5>
      <p className="text-sm text-muted">Only buildings with three or more apartments are in this record.</p>
      <Facts rows={[
        ["Stories (legal)", building.stories], ["Apartments, class A (residential)", building.classAUnits], ["Units, class B (temporary housing)", building.classBUnits], ["Class (Department of Buildings)", building.dobClass],
      ]} />
    </>}
    {!lot && !building && <p className="mt-2 text-sm text-muted">No records were found for this building or tax lot. That does not mean the building has no such facts.</p>}
    {limits([
      "Year built and the years of alterations come from the City planning tax-lot file and can be missing or rounded for old buildings. A major alteration is one recorded by the Department of City Planning, not a list of all renovation work.",
      "The tax lot and the building are different things: a lot can hold several buildings and a building can stand on several lots.",
    ])}
  </>;
}

function Registration({ data, envelope }: { data: HpdRegistration; envelope: BlockEnvelope }) {
  return <>
    {data.unavailable.length > 0 && <p className="mt-2 ui-notice">Not available right now: {data.unavailable.join(", ")}.</p>}
    {data.registered
      ? <Facts rows={[
        ["HPD registration", "Registered"], ["Last registered", data.lastRegistered ? day(data.lastRegistered) : null], ["Registration valid until", data.validUntil ? day(data.validUntil) : null],
        ["HPD management program (code as published)", data.managementProgram ? (data.managementProgram) : null], ["HPD record status", data.recordStatus],
      ]} />
      : <p className="mt-2 text-sm text-muted">No HPD multiple dwelling registration was found for this building ({envelope.source.publisher}). Small buildings and some others are not required to register.</p>}
    {data.agents.length > 0 && <>
      <h5 className="mt-3 font-semibold">Managing agent registered with HPD</h5>
      <ul className="list-disc pl-5">{data.agents.map(agent => <li key={agent} className="wrap-anywhere">{agent}</li>)}</ul>
      <p className="text-sm text-muted">Business names only, as registered. Owners and individuals are not shown.</p>
    </>}
    {data.registered && data.agents.length === 0 && data.agentsWithheld === 0 && <p className="mt-2 text-sm text-muted">No managing agent business is listed in the registration.</p>}
    {data.agentsWithheld > 0 && <p className="mt-2 text-sm text-muted">{data.agentsWithheld === 1 ? "One managing agent name is" : `${data.agentsWithheld} managing agent names are`} not shown because it cannot be confirmed to be a company.</p>}
    {limits([
      "A registration lists who answers to HPD. It does not say who owns the building, and it does not say whether the building or any apartment is rent stabilized.",
      "Names of owners and officers are not shown; they are often private people. A small manager can be registered under a personal name; a registration that carries a person's name is not read.",
    ])}
  </>;
}

function Energy({ data }: { data: BuildingEnergy }) {
  return <>
    {data.properties.length === 0
      ? <p className="mt-2 text-sm text-muted">No energy report was found for tax lot {data.bbl}. Only large buildings must report, so most smaller buildings have none.</p>
      : data.properties.map((property, index) => <div key={index} className="mt-3 rounded-xl border border-line p-3">
        <h5 className="font-semibold">{property.propertyType ?? "Property"}{property.yearBuilt ? ` · built ${property.yearBuilt}` : ""}{property.buildings && property.buildings > 1 ? ` · ${property.buildings} buildings` : ""}</h5>
        <table className="mt-2 w-full text-sm">
          <caption className="sr-only">Owner-reported energy figures by year</caption>
          <thead><tr className="text-left text-muted"><th scope="col" className="py-1 pr-3">Year</th><th scope="col" className="py-1 pr-3">ENERGY STAR score</th><th scope="col" className="py-1">Site energy use (kBtu/sq ft)</th></tr></thead>
          <tbody>{property.reports.map(report => <tr key={report.year} className="border-t border-line"><td className="py-1 pr-3">{report.year}</td>
            <td className="py-1 pr-3 tabular-nums">{report.energyStarScore ?? "No score"}</td><td className="py-1 tabular-nums">{report.siteEui ?? "Not stated"}</td></tr>)}</tbody>
        </table>
      </div>)}
    {limits([
      "Owners of large buildings report these figures under Local Law 84; the City publishes them without checking every value. A score of 1 to 100 compares similar buildings nationally, and smaller buildings and many apartment houses have none.",
      "The figures are for the whole tax-lot property, which can hold several buildings.",
    ])}
  </>;
}

function Permits({ data }: { data: PermitSummary }) {
  return <>
    {data.total === 0
      ? <p className="mt-2 text-sm text-muted">No permits issued since {day(data.since)} were found in DOB NOW for this building. That does not mean no work was done.</p>
      : <>
        <p className="mt-2"><strong className="text-2xl tabular-nums">{number(data.total)}</strong> permits issued since {day(data.since)}
          {data.latestIssued && <> · latest issued {day(data.latestIssued)}</>} · {number(data.notSignedOff)} not yet signed off by the Department of Buildings</p>
        <table className="mt-2 w-full text-sm">
          <caption className="sr-only">Permits by type of work</caption>
          <thead><tr className="text-left text-muted"><th scope="col" className="py-1 pr-3">Type of work</th><th scope="col" className="py-1">Permits</th></tr></thead>
          <tbody>{data.byWorkType.map(row => <tr key={row.type} className="border-t border-line"><td className="py-1 pr-3">{row.type}</td><td className="py-1 tabular-nums">{number(row.count)}</td></tr>)}</tbody>
        </table>
      </>}
    {limits([
      "Only permits of the Department of Buildings' DOB NOW system are counted. Older filings are in another system and are not included.",
      "A permit is permission to do work, not proof that it was done. Descriptions, applicants and owners are not shown.",
    ])}
  </>;
}

const buildingEntries = [
  { block: "building-characteristics", title: "Year built, floors, units and type", action: "Show building facts" },
  { block: "building-registration", title: "HPD registration and managing agent", action: "Show registration" },
  { block: "building-energy", title: "Energy use", action: "Show energy reports" },
  { block: "building-permits", title: "Construction permits (last 3 years)", action: "Show permits" },
] as const;

function BuildingBody({ block, envelope }: { block: string; envelope: BlockEnvelope }) {
  switch (block) {
    case "building-characteristics": return <Characteristics data={envelope.data as BuildingCharacteristics} />;
    case "building-registration": return <Registration data={envelope.data as HpdRegistration} envelope={envelope} />;
    case "building-energy": return <Energy data={envelope.data as BuildingEnergy} />;
    case "building-permits": return <Permits data={envelope.data as PermitSummary} />;
    default: return null;
  }
}

export function BuildingInfoPanel({ bin, slots, queue, onEnvelope }: { bin: string; slots: Partial<Record<string, Slot>>; queue: LoadQueue; onEnvelope: Report }) {
  const entries = buildingEntries.filter(entry => slots[entry.block]);
  if (!entries.length) return null;
  return <section aria-labelledby="building-information" className="mt-8 ui-card p-5 sm:p-7">
    <h2 id="building-information" className="display scroll-mt-4 text-2xl">Building Information</h2>
    <p className="mt-2 text-sm text-muted">
      Facts from public records of New York City agencies. Each part is loaded on its own. Nothing here says whether the building or an
      apartment is rent stabilized, and no owner is named.
    </p>
    {entries.map(entry => <LoadSection key={entry.block} bin={bin} block={entry.block} title={entry.title} action={entry.action} level={4}
      queue={queue} initial={slots[entry.block]?.initial ?? null} onEnvelope={onEnvelope}
      body={envelope => <BuildingBody block={entry.block} envelope={envelope} />} />)}
    <div className="mt-4">
      <h4 className="text-lg font-semibold">Rent regulation</h4>
      <p className="mt-1 text-sm text-muted">
        RentInside does not show whether this building or any apartment is rent stabilized. The City&apos;s lists of rent-stabilized buildings are published as
        documents, not as data this page can check, and a building&apos;s status never proves the status of one apartment. Ask the apartment&apos;s owner for its rent
        history, or the state agency that regulates rents (NYS Homes and Community Renewal).
      </p>
    </div>
  </section>;
}

// ------------------------------------------------------------ environment

function Construction({ data }: { data: NonNullable<Environment["construction"]> }) {
  return <div className="mt-4">
    <h4 className="font-semibold">Construction permits nearby <span className="text-sm font-normal text-muted">· within about {data.radiusMeters} m (a square area)</span></h4>
    {data.permits === 0
      ? <p className="mt-1 text-sm text-muted">No issued, unfinished permits of DOB NOW were found in this area. That does not mean there is no work.</p>
      : <>
        <p className="mt-1"><strong className="text-2xl tabular-nums">{number(data.permits)}</strong> permits issued and not signed off, at {number(data.buildings)} building{data.buildings === 1 ? "" : "s"}</p>
        <table className="mt-1 w-full text-sm">
          <caption className="sr-only">Nearby permits by type of work</caption>
          <thead><tr className="text-left text-muted"><th scope="col" className="py-1 pr-3">Type of work</th><th scope="col" className="py-1">Permits</th></tr></thead>
          <tbody>{data.byWorkType.map(row => <tr key={row.type} className="border-t border-line"><td className="py-1 pr-3">{row.type}</td><td className="py-1 tabular-nums">{number(row.permits)}</td></tr>)}</tbody>
        </table>
      </>}
    <p className="mt-1 text-xs text-muted">Incomplete: only permits of the DOB NOW system are counted (older filings are in another system), and the area is a square, not a circle. Permits are not sites: one site can hold many. A permit does not show that work is under way or how loud it is.</p>
  </div>;
}

/** Said next to the list, not only in the details: these lists are known to be incomplete. */
const footnotes: Record<string, string> = {
  cemeteries: "Incomplete: the source lists only 12 cemeteries in the whole city, so a cemetery nearby may be missing.",
  industrial: "Incomplete: lots are found by one point each, so a large industrial lot whose edge is near can be missed. Only the recorded land use is shown, not what happens there.",
  highways: "Roadways typed as highways only; ramps, bridges and tunnels are not counted.",
  rail: "Surface and elevated tracks only; underground subway lines are not shown.",
};

function EnvironmentBody({ envelope }: { envelope: BlockEnvelope }) {
  const data = envelope.data as Environment;
  return <>
    <p className="mt-2 text-sm text-muted">Distances are straight lines (to the nearest point of a road, railway or lot). Being near something does not mean there is noise or any danger. Nearest first.</p>
    {data.groups.map(item => <PlaceList key={item.id} group={item} footnote={footnotes[item.id]} />)}
    {data.construction && <Construction data={data.construction} />}
    {limits([
      "Highways are the roadways typed as highways in the City street centerline file; ramps, bridges and tunnels are not counted. Railways are the surface and elevated tracks mapped by the City (including elevated subway lines); underground subway lines are not shown.",
      "Fire stations, hospitals and cemeteries come from the City Planning Facilities Database. Only 12 cemeteries are in it, so a cemetery can be missing. Hospitals are listed with their emergency use unknown.",
      "Industrial places are tax lots whose recorded use is industrial or manufacturing; the position is the lot's point, not its outline, so a large lot whose edge is near can be missed.",
      "Noise from aircraft, traffic volume, air quality and the actual use of any place are not measured here.",
    ])}
  </>;
}

const floodNote = (zone: FloodZone) => zone.zone === null
  ? "The building's point is not inside any area of the FEMA flood map data used here. That is not a statement that there is no flood risk."
  : zone.specialFloodHazardArea
    ? "On the FEMA map, the building's point is in a special flood hazard area: an area with a 1% chance of flooding in any year. Flood insurance can be required for a mortgage here."
    : "On the FEMA map, the building's point is outside the special flood hazard areas. That is not a statement that there is no flood risk.";

function FloodBody({ data }: { data: FloodZone }) {
  return <>
    <p className="mt-2">{floodNote(data)}</p>
    <Facts rows={[["Flood zone code", data.zone ?? "None mapped"], ["Zone description", data.subtype]]} />
    {limits([
      "This is the FEMA National Flood Hazard Layer, the map used for flood insurance rules. It is a classification, not a forecast: flooding can happen outside a zone, and a zone does not say a building has flooded.",
      "The result is for the building's point, not each floor. A basement or a ground floor can be at more risk than the zone suggests. Newer City or FEMA maps may differ from this layer.",
    ])}
  </>;
}

export function EnvironmentPanel({ bin, slots, queue, onEnvelope }: { bin: string; slots: Partial<Record<string, Slot>>; queue: LoadQueue; onEnvelope: Report }) {
  const entries = [
    { block: "environment-nearby", title: "Roads, railways, stations, industry and construction", action: "Show nearby factors", render: (envelope: BlockEnvelope) => <EnvironmentBody envelope={envelope} /> },
    { block: "flood-zone", title: "Flood zone", action: "Show flood zone", render: (envelope: BlockEnvelope) => <FloodBody data={envelope.data as FloodZone} /> },
  ].filter(entry => slots[entry.block]);
  if (!entries.length) return null;
  return <section aria-labelledby="environmental-factors" className="mt-8 ui-card p-5 sm:p-7">
    <h2 id="environmental-factors" className="display scroll-mt-4 text-2xl">Noise &amp; Environmental Factors</h2>
    <p className="mt-2 text-sm text-muted">
      What public maps and records show near this building. Nearness is not a measurement of noise, pollution or danger, and nothing here is a score.
    </p>
    {entries.map(entry => <LoadSection key={entry.block} bin={bin} block={entry.block} title={entry.title} action={entry.action} level={4}
      queue={queue} initial={slots[entry.block]?.initial ?? null} onEnvelope={onEnvelope} body={entry.render}
      notApplicable={entry.block === "flood-zone" ? "This building has no verified location, so its flood zone cannot be looked up. That is not a statement that there is no flood risk." : noLocation}
      failureNote={entry.block === "flood-zone" ? "That is not a statement that there is no flood risk: check the FEMA flood map or ask your insurer." : undefined} />)}
  </section>;
}

