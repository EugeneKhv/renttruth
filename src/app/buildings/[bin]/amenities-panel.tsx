"use client";

import { useState, type ReactNode } from "react";
import { amenityBlocks } from "@/lib/amenity-blocks";
import { amenityGroupLabels } from "@/lib/city-labels";
import type { LoadQueue } from "@/lib/load-queue";
import type { Amenities, PlaceGroup } from "@/lib/server/city-data/amenities-common";
import type { Schools } from "@/lib/server/city-data/amenities-education";
import type { BlockEnvelope } from "@/lib/server/city-data/contract";
import { LoadSection } from "./city-section";
import { Disclosure } from "./housing-panel";

type Slot = { initial: BlockEnvelope | null } | null;

const shown = 5;
export const noLocation = "This building has no verified location, so no nearby places can be shown.";

export const distance = (meters: number) => meters >= 1000 ? `${(meters / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 })} km` : `${meters} m`;

export function PlaceList({ group, footnote }: { group: PlaceGroup; footnote?: string }) {
  const [all, setAll] = useState(false);
  const title = amenityGroupLabels[group.id] ?? group.id;
  const visible = all ? group.places : group.places.slice(0, shown);
  return <div className="mt-4">
    <h4 className="font-semibold">{title} <span className="text-sm font-normal text-muted">· searched within {distance(group.radiusMeters)}</span></h4>
    {group.places.length === 0
      ? <p className="mt-1 text-sm text-muted">No records in this dataset within {distance(group.radiusMeters)}. That does not mean there are none.</p>
      : <ul className="mt-1">
        {visible.map(place => <li key={`${place.name}|${place.address}|${place.meters}`} className="border-t border-line py-2 first:border-t-0">
          <div className="flex items-baseline justify-between gap-3">
            <span className="font-semibold wrap-anywhere">{place.name}</span>
            <span className="shrink-0 text-sm tabular-nums text-muted">{place.meters === 0 ? "at the edge" : `about ${distance(place.meters)}`}</span>
          </div>
          {place.address && <p className="text-sm text-muted wrap-anywhere">{place.address}</p>}
          {place.tags.length > 0 && <ul className="mt-1 flex flex-wrap gap-1" aria-label="Labels">
            {place.tags.map(tag => <li key={tag} className="rounded-full border border-line px-2 py-0.5 text-xs">{tag}</li>)}
          </ul>}
          {place.note && <p className="mt-1 text-xs text-muted">{place.note}</p>}
        </li>)}
      </ul>}
    {group.places.length > shown && <button type="button" className="mt-1 ui-secondary" aria-expanded={all} onClick={() => setAll(value => !value)}>
      {all ? "Show fewer" : `Show ${group.places.length - shown} more`}
    </button>}
    {group.more && <p className="mt-1 text-xs text-muted">More places exist within this distance; only the nearest are shown.</p>}
    {footnote && <p className="mt-1 text-xs text-muted">{footnote}</p>}
  </div>;
}

export function Lists({ envelope, children }: { envelope: BlockEnvelope; children?: ReactNode }) {
  const data = envelope.data as Amenities;
  return <>
    <p className="mt-2 text-sm text-muted">Distances are straight lines, not walking routes or travel times. Nearest first.</p>
    {data.groups.map(item => <PlaceList key={item.id} group={item} />)}
    {children}
  </>;
}

export const limits = (items: string[]) => <Disclosure summary="What this data does and does not show">
  <ul className="list-disc space-y-1 pl-5 text-sm text-muted">{items.map(item => <li key={item}>{item}</li>)}</ul>
</Disclosure>;

function Transit({ envelope }: { envelope: BlockEnvelope }) {
  return <Lists envelope={envelope}>{limits([
    "Lines are the daytime services listed by the MTA for each station; entrances are as listed in the MTA entrances dataset. Closures, schedules and real-time service are not shown.",
    "Bus stops are those in effect in the latest MTA bundle, with the routes that serve them. Commuter rail, ferries and bike share are not included.",
    "The distance is measured in a straight line, so the walk is longer, and a river, a railway or a fence can make it much longer.",
  ])}</Lists>;
}

function Parking({ envelope }: { envelope: BlockEnvelope }) {
  return <Lists envelope={envelope}>{limits([
    "These are parking meters of the Department of Transportation and the hours posted for them. They do not show whether any space is free, prices, parking rules such as street cleaning, or no-parking signs.",
    "Private garages and lots are not listed: no reliable open source of them is used. An empty list does not mean there is no parking.",
  ])}</Lists>;
}

function SchoolsBody({ envelope }: { envelope: BlockEnvelope }) {
  const { zone } = envelope.data as Schools;
  return <Lists envelope={envelope}>
    <div className="mt-4">
      <h4 className="font-semibold">Elementary school zone (2024-2025, historical)</h4>
      {zone
        ? <p className="mt-1 text-sm">In the {zone.schoolYear} Department of Education zone map, this location was in the zone of school {zone.label}{zone.district ? `, district ${zone.district}` : ""}. These are historical boundaries, not necessarily the current ones: confirm with the Department of Education.</p>
        : <p className="mt-1 text-sm text-muted">No elementary zone was found for this location in the historical 2024-2025 zone map. The Department of Education may have changed zones since.</p>}
    </div>
    {limits([
      "The schools listed are the nearest by straight line. Living near a school or inside its zone does not guarantee a seat: ask the Department of Education.",
      "The newest zone data published on NYC Open Data (checked 2026-12-16) is for the 2024-2025 school year. It is shown as historical and is not presented as current boundaries. Middle and high school zone maps for that year exist but are not shown here.",
      "Public, charter and non-public schools come from the Department of City Planning Facilities Database, which is updated about twice a year.",
    ])}
  </Lists>;
}

function Childcare({ envelope }: { envelope: BlockEnvelope }) {
  return <Lists envelope={envelope}>{limits([
    "Day care centers and DOE universal pre-K sites from the Department of City Planning Facilities Database. Home-based family child care is not listed.",
    "Whether a site has openings, its fees, licence status and inspection history are not shown.",
  ])}</Lists>;
}

function Groceries({ envelope }: { envelope: BlockEnvelope }) {
  return <Lists envelope={envelope}>
    <div className="mt-4">
      <h4 className="font-semibold">Pharmacies</h4>
      <p className="mt-1 text-sm text-muted">Pharmacy information is not yet available in RentInside, so none are shown here. That does not mean there are none nearby.</p>
    </div>
    {limits([
      "Stores licensed by the State Department of Agriculture and Markets as retail food stores. The list includes supermarkets, delis, convenience stores, pharmacies and specialty shops, so a licence alone does not mean a full grocery.",
      "Stores are not sorted by size: the floor area in the State file is unreliable. Opening hours, prices and what a store sells are not shown. Only the trade name is used.",
    ])}
  </Lists>;
}

function Healthcare({ envelope }: { envelope: BlockEnvelope }) {
  return <Lists envelope={envelope}>{limits([
    "Hospitals and clinics licensed under Article 28 of the State Public Health Law. Individual doctors' offices, dentists and pharmacies are mostly not in this list.",
    "Services offered, accepted insurance, hours and quality are not shown, and there is no rating. In an emergency call 911.",
  ])}</Lists>;
}

function Parks({ envelope }: { envelope: BlockEnvelope }) {
  return <Lists envelope={envelope}>{limits([
    "For parks and playgrounds the distance is to the nearest edge of the area mapped by NYC Parks, which is not always an entrance. A distance of 0 means the point is inside or at the edge.",
    "Athletic facilities are counted by sport inside parks; the listed distance is to the nearest one. Other places to play may exist. Opening hours and conditions are not shown.",
    "Libraries are public library branches from the Department of City Planning Facilities Database.",
  ])}</Lists>;
}

type Entry = { block: (typeof amenityBlocks)[number]; title: string; action: string; render: (envelope: BlockEnvelope) => ReactNode };
const groups: Array<{ id: string; title: string; entries: Entry[] }> = [
  { id: "transit", title: "Public Transportation", entries: [{ block: "transit-nearby", title: "Subway and bus", action: "Show nearby transit", render: envelope => <Transit envelope={envelope} /> }] },
  { id: "parking", title: "Parking", entries: [{ block: "parking-nearby", title: "Parking meters", action: "Show parking meters", render: envelope => <Parking envelope={envelope} /> }] },
  { id: "education", title: "Education & Childcare", entries: [
    { block: "schools-nearby", title: "Schools and school zone", action: "Show schools", render: envelope => <SchoolsBody envelope={envelope} /> },
    { block: "childcare-nearby", title: "Day care and pre-K", action: "Show child care", render: envelope => <Childcare envelope={envelope} /> },
  ] },
  { id: "shopping", title: "Shopping", entries: [{ block: "groceries-nearby", title: "Food stores and pharmacies", action: "Show food stores", render: envelope => <Groceries envelope={envelope} /> }] },
  { id: "healthcare", title: "Healthcare", entries: [{ block: "healthcare-nearby", title: "Hospitals and clinics", action: "Show hospitals and clinics", render: envelope => <Healthcare envelope={envelope} /> }] },
  { id: "parks", title: "Parks & Recreation", entries: [{ block: "parks-nearby", title: "Parks, playgrounds, sports and libraries", action: "Show parks and recreation", render: envelope => <Parks envelope={envelope} /> }] },
];

export function AmenitiesPanel({ bin, slots, queue, onEnvelope }: { bin: string; slots: Partial<Record<string, Slot>>; queue: LoadQueue; onEnvelope?: (block: string, envelope: BlockEnvelope) => void }) {
  const visible = groups.map(item => ({ ...item, entries: item.entries.filter(entry => slots[entry.block]) })).filter(item => item.entries.length);
  if (!visible.length) return null;
  return (
    <section aria-labelledby="neighborhood-amenities" className="mt-8 ui-card p-5 sm:p-7">
      <h2 id="neighborhood-amenities" className="display scroll-mt-4 text-2xl">Neighborhood &amp; Amenities</h2>
      <p className="mt-2 text-sm text-muted">
        Places near this building from public records of New York City and State agencies and the MTA. Each part is loaded on its own.
        Distances are straight lines from the building, not walking routes. A list shows what the records contain: a missing place may still exist,
        and nothing here is a score or a rating of the neighborhood.
      </p>
      {visible.map(item => <div key={item.id} className="mt-6 border-t border-line pt-4">
        <h3 className="display text-xl">{item.title}</h3>
        {item.entries.map(entry => <LoadSection key={entry.block} bin={bin} block={entry.block} title={entry.title} action={entry.action} level={4}
          queue={queue} initial={slots[entry.block]?.initial ?? null} body={entry.render} notApplicable={noLocation} onEnvelope={onEnvelope} />)}
      </div>)}
    </section>
  );
}
