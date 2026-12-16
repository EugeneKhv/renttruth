"use client";

import { useEffect, useState, type ReactNode } from "react";
import { LoadQueue, type QueueState } from "@/lib/load-queue";
import { crimeLabels, nyc311Labels, rodentResultLabels, vacateScopeLabels } from "@/lib/city-labels";
import type { BlockEnvelope } from "@/lib/server/city-data/contract";
import type { DobComplaints } from "@/lib/server/city-data/dob-complaints";
import type { DobSource, DobViolations } from "@/lib/server/city-data/dob-violations";
import type { RodentInspections } from "@/lib/server/city-data/dohmh-rodents";
import type { HpdBedbugs } from "@/lib/server/city-data/hpd-bedbugs";
import type { HpdVacateOrders, VacateOrder } from "@/lib/server/city-data/hpd-vacate";
import type { NypdNeighborhoodCrime } from "@/lib/server/city-data/nypd-crime";
import type { Nyc311 } from "@/lib/server/city-data/nyc311";
import { day, Disclosure, number, Provenance, Table, useBlock } from "./housing-panel";

type Slot = { initial: BlockEnvelope | null } | null;
type Slots = Partial<Record<string, Slot>>;

const sections = [
  { block: "dob-violations", title: "Department of Buildings violations", action: "Show DOB violations" },
  { block: "dob-complaints", title: "Department of Buildings complaints", action: "Show DOB complaints" },
  { block: "hpd-vacate-orders", title: "HPD vacate orders", action: "Show vacate orders" },
  { block: "nyc311-lot-requests", title: "311 service requests for the tax lot", action: "Show 311 requests" },
  { block: "dohmh-rodents", title: "Rodent inspections", action: "Show rodent inspections" },
  { block: "hpd-bedbugs", title: "Bedbug reports filed by the owner", action: "Show bedbug reports" },
  { block: "nypd-neighborhood-crime", title: "Neighborhood Crime Statistics", action: "Show neighborhood statistics" },
] as const;

/** At most this many sections load at once on one page; the others wait for their turn. */
export const pageLoadLimit = 2;

export function CityRecordsPanel({ bin, slots }: { bin: string; slots: Slots }) {
  const [queue] = useState(() => new LoadQueue(pageLoadLimit));
  // Leaving the page (client navigation or a real page change) cancels waiting and running requests.
  // On a real page change the browser aborts the running ones itself; the waiting ones must not
  // start in their place, so they are dropped first.
  useEffect(() => {
    const leave = () => queue.cancelAll();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [queue]);
  const enabled = sections.filter(section => slots[section.block]);
  if (!enabled.length) return null;
  return (
    <section aria-labelledby="city-records" className="mt-8 ui-card p-5 sm:p-7">
      <h2 id="city-records" className="display scroll-mt-4 text-2xl">Safety, service requests and pests</h2>
      <p className="mt-2 text-sm text-muted">
        Public records of several City agencies. Each part is loaded on its own and describes what
        that agency recorded. The parts overlap (one problem can appear in several of them), so they
        are never added together, and nothing here is a score or a rating of the building.
      </p>
      {enabled.map(section => <Section key={section.block} bin={bin} section={section} queue={queue}
        initial={slots[section.block]?.initial ?? null} />)}
    </section>
  );
}

function Section({ bin, section, initial, queue }: {
  bin: string; section: (typeof sections)[number]; initial: BlockEnvelope | null; queue: LoadQueue;
}) {
  const block = useBlock(bin, section.block, initial);
  const [turn, setTurn] = useState<QueueState>({ phase: "idle" });
  const { envelope, loading, failure } = block;
  const needsLoad = !envelope?.data || envelope.status === "stale";
  return (
    <div className="mt-6 border-t border-line pt-4" aria-busy={loading}>
      <h3 className="display text-xl">{section.title}</h3>
      {needsLoad && turn.phase !== "queued" && <button type="button" className="mt-2 ui-secondary" disabled={loading || turn.phase !== "idle"}
        onClick={() => queue.request({ key: section.block, run: signal => block.load(signal), onState: setTurn })}>
        {loading ? "Loading…" : failure ? "Try again" : envelope?.status === "stale" ? "Refresh" : section.action}
      </button>}
      {turn.phase === "queued" && <div className="mt-2 flex flex-wrap items-center gap-3">
        <p className="text-sm text-muted">
          Waiting for its turn: {turn.ahead} section{turn.ahead === 1 ? "" : "s"} ahead. At most {pageLoadLimit} sections load at a time.
        </p>
        <button type="button" className="ui-secondary" onClick={() => queue.cancel(section.block)}>Cancel</button>
      </div>}
      <p role="status" className="sr-only">{turn.phase === "queued" ? `${section.title} is waiting for its turn`
        : loading ? `Loading ${section.title}` : envelope?.data ? `${section.title} shown` : ""}</p>
      {failure && <p role="alert" className="mt-2 ui-notice">{failure}</p>}
      {envelope?.status === "not_applicable" && <p className="mt-2 text-sm text-muted">
        {section.block === "nypd-neighborhood-crime"
          ? "This building has no verified location, so no neighborhood statistics can be shown."
          : "These records cannot be matched to this building or tax lot with certainty."}
      </p>}
      {envelope?.data != null && <>
        {envelope.status === "stale" && <p className="mt-2 ui-notice">
          This is an older copy, retrieved {day(envelope.retrievedAt)}.
        </p>}
        {envelope.coverage.state === "partial" && <p className="mt-2 ui-notice">
          Incomplete: the source holds more records than could be processed. Treat counts as minimums.
        </p>}
        <Body block={section.block} envelope={envelope} />
        <Provenance envelope={envelope} />
      </>}
    </div>
  );
}

function Body({ block, envelope }: { block: string; envelope: BlockEnvelope }): ReactNode {
  switch (block) {
    case "dob-violations": return <Dob data={envelope.data as DobViolations} since={day(envelope.coverage.from)} />;
    case "dob-complaints": return <DobComplaintsView data={envelope.data as DobComplaints} envelope={envelope} />;
    case "hpd-vacate-orders": return <Vacate data={envelope.data as HpdVacateOrders} />;
    case "nyc311-lot-requests": return <Lot311 data={envelope.data as Nyc311} envelope={envelope} />;
    case "dohmh-rodents": return <Rodents data={envelope.data as RodentInspections} envelope={envelope} />;
    case "hpd-bedbugs": return <Bedbugs data={envelope.data as HpdBedbugs} />;
    case "nypd-neighborhood-crime": return <NeighborhoodCrime data={envelope.data as NypdNeighborhoodCrime} />;
    default: return null;
  }
}

function Excluded({ count }: { count: number }) {
  return count > 0 ? <p className="mt-2 text-sm text-muted">
    {number(count)} record(s) of this identification number lie on a different tax lot and are not counted.
  </p> : null;
}

function DobSourceView({ source, since }: { source: DobSource; since: string }) {
  return <div className="mt-4 rounded-xl border border-line p-3">
    <h4 className="font-semibold wrap-anywhere">{source.label}</h4>
    <p className="mt-1">
      <strong className="text-2xl tabular-nums">{number(source.active)}</strong> active, counted regardless of age
      {source.activeHazardous !== null && <> · {number(source.activeHazardous)} marked hazardous by the source</>}
    </p>
    {source.oldestActiveIssued && <p className="text-sm text-muted">Oldest active issued {day(source.oldestActiveIssued)}.</p>}
    {source.activeByType.length > 0 && <Disclosure summary="Active by type">
      <Table caption="Active violations by type as published" head={["Type", "Count"]}
        rows={source.activeByType.map(({ type, count }) => [type, count])} />
    </Disclosure>}
    <p className="mt-1 text-sm text-muted">
      Not-active records are counted from {since}, by {source.closedBasis === "issue"
        ? "the date of issue (this dataset publishes no closing date)"
        : "the date of disposition, or the date of issue where there is none"}.
    </p>
    {source.closedInPeriod.length > 0 && <Disclosure summary={`Not active, since ${since}`}>
      <Table caption="Other records by published status" head={["Status", "Count"]}
        rows={source.closedInPeriod.map(({ status, count }) => [status, count])} />
    </Disclosure>}
    <Excluded count={source.excludedRecords} />
  </div>;
}

function Dob({ data, since }: { data: DobViolations; since: string }) {
  return <>
    <p className="mt-2 text-sm text-muted">
      DOB publishes violations in three datasets, and some violations appear in more than one. They
      are shown separately and not added together. A violation is a citation, not a finding about
      the whole building.
    </p>
    <p className="mt-2 ui-notice">
      The datasets do not count the same way: active records are counted at any age, but records that
      are no longer active enter the period by different dates (stated under each dataset), and their
      statuses are the datasets’ own words. Figures from different datasets are not directly comparable.
    </p>
    {data.sources.map(source => <DobSourceView key={source.id} source={source} since={since} />)}
  </>;
}

function DobComplaintsView({ data, envelope }: { data: DobComplaints; envelope: BlockEnvelope }) {
  const active = data.active.reduce((sum, row) => sum + row.count, 0);
  const closed = data.closed.reduce((sum, row) => sum + row.count, 0);
  return <>
    <p className="mt-2">
      <strong className="text-2xl tabular-nums">{number(active)}</strong> active complaint(s), counted regardless of
      age; {number(closed)} closed since {day(envelope.coverage.from)}.
    </p>
    <p className="mt-1 text-sm text-muted">
      A complaint is a report, not proof. DOB data does not say whether an inspection confirmed it.
      Complaints are counted by whole months.
    </p>
    {(data.active.length > 0 || data.closed.length > 0) && <Table caption="Complaints by year entered"
      head={["Year", "Active", "Closed"]}
      rows={[...new Set([...data.active, ...data.closed].map(row => row.year))].sort((a, b) => b - a).map((year): [string, number, number] =>
        [String(year), data.active.find(row => row.year === year)?.count ?? 0, data.closed.find(row => row.year === year)?.count ?? 0])} />}
  </>;
}

function OrderList({ orders }: { orders: VacateOrder[] }) {
  return <ul className="mt-2 text-sm">
    {orders.map((order, index) => <li key={index} className="border-t border-line py-2">
      <p className="font-semibold">{vacateScopeLabels[order.scope]} · {order.reason}</p>
      <p className="text-muted">
        Effective {day(order.effective)}
        {order.rescinded ? ` · rescinded ${day(order.rescinded)}` : " · no rescind date published"}
        {order.units !== null && ` · ${number(order.units)} unit(s)`}
      </p>
    </li>)}
  </ul>;
}

function Vacate({ data }: { data: HpdVacateOrders }) {
  const none = data.withoutRescindDate.length + data.rescinded.length === 0;
  return <>
    <p className="mt-2 text-sm text-muted">
      HPD does not publish whether an order is still in force. An order without a rescind date may be
      current or may simply never have been updated, so none is described here as current.
    </p>
    {none ? <p className="mt-2">No vacate orders are listed for this building.</p> : <>
      {data.withoutRescindDate.length > 0 && <>
        <p className="mt-3 font-semibold">{number(data.withoutRescindDate.length)} order(s) with no rescind date published</p>
        <OrderList orders={data.withoutRescindDate} />
      </>}
      {data.rescinded.length > 0 && <Disclosure summary={`Rescinded in the period: ${number(data.rescinded.length)}`}>
        <OrderList orders={data.rescinded} />
      </Disclosure>}
    </>}
    <Excluded count={data.excludedRecords} />
  </>;
}

function Lot311({ data, envelope }: { data: Nyc311; envelope: BlockEnvelope }) {
  return <>
    <p className="mt-2 text-sm text-muted">
      311 records the tax lot (BBL {data.lot}), not the building. If the lot holds several buildings,
      requests for any of them are included. Many of these requests are the same events HPD and DOB
      record separately, so they are not combined with those counts. A request is what a caller
      reported, not a confirmed condition.
    </p>
    {data.categories.length === 0 ? <p className="mt-2">
      No matching requests from {day(envelope.coverage.from)} to {day(envelope.coverage.to)}.
    </p> : <>
      <Table caption={`Requests from ${day(envelope.coverage.from)} to ${day(envelope.coverage.to)}`}
        head={["Category", "Requests", "Not closed"]}
        rows={data.categories.map((entry): [string, number, number] => [
          `${(nyc311Labels[entry.category] ?? nyc311Labels.other).label} (${entry.agencies.join(", ")})`, entry.count, entry.open])} />
      <Disclosure summary="Requests by year">
        {data.categories.map(entry => <Table key={entry.category}
          caption={(nyc311Labels[entry.category] ?? nyc311Labels.other).label} head={["Year", "Requests"]}
          rows={entry.byYear.map(({ year, count }) => [String(year), count])} />)}
      </Disclosure>
    </>}
  </>;
}

function Rodents({ data, envelope }: { data: RodentInspections; envelope: BlockEnvelope }) {
  return <>
    <p className="mt-2 text-sm text-muted">
      DOHMH inspects properties for a reason, such as a complaint or a program. No record does
      <strong> not</strong> mean there are no rodents, only that none were recorded. More records can
      also mean more inspections, not more rodents.
    </p>
    {data.records === 0 ? <p className="mt-2">
      No inspection records from {day(envelope.coverage.from)} to {day(envelope.coverage.to)}.
    </p> : <>
      <p className="mt-2">
        <strong className="text-2xl tabular-nums">{number(data.activeSigns)}</strong> record(s) state active rat signs;
        {" "}{number(data.records)} visit record(s) in total.
      </p>
      <p className="text-sm text-muted">
        Last record {day(data.lastRecord)}.{" "}
        {data.lastActiveSigns ? `Last active rat signs recorded ${day(data.lastActiveSigns)}.` : "No active rat signs recorded in the period."}
      </p>
      <Table caption="Records by result" head={["Result", "Count"]}
        rows={data.byResult.map(({ result, count }) => [rodentResultLabels[result] ?? rodentResultLabels.other, count])} />
      <Disclosure summary="By year">
        <Table caption="Visit records and active rat signs by year" head={["Year", "Records", "Active signs"]}
          rows={data.byYear.map(({ year, records, activeSigns }): [string, number, number] => [String(year), records, activeSigns])} />
      </Disclosure>
    </>}
    <Excluded count={data.excludedRecords} />
  </>;
}

function Bedbugs({ data }: { data: HpdBedbugs }) {
  const { identity, filings } = data;
  return <>
    <p className="mt-2 text-sm text-muted">
      Owners of multiple dwellings file an annual report built from what tenants tell them. It is
      self-reported, not an inspection, and it does not show how many units are infested today.
      A building with no filing is not shown to be free of bedbugs.
    </p>
    {identity.state === "no_hpd_record" && <p className="mt-2 ui-notice">
      HPD lists no building under this identification number, so no reports can be shown.
    </p>}
    {identity.state === "conflict" && <p className="mt-2 ui-notice">
      HPD places this building identification number on a different tax lot. Reports are not attributed to this building.
    </p>}
    {filings && (filings.length === 0 ? <p className="mt-2">No annual reports were found for the period.</p> :
      <>
        <p className="mt-3 font-semibold">Annual reports by reporting period</p>
        <ul className="text-sm">{filings.map(filing => <li key={`${filing.periodStart}-${filing.periodEnd}`} className="mt-2 border-t border-line pt-2">
          <p className="font-semibold">{day(filing.periodStart)} to {day(filing.periodEnd)}
            <span className="font-normal text-muted"> · filed {day(filing.filedOn)}</span></p>
          <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
            {([["Units in building", filing.dwellingUnits], ["Reported infested", filing.infestedUnits],
              ["Eradicated", filing.eradicatedUnits], ["Re-infested", filing.reinfestedUnits]] as const).map(([name, value]) =>
              <div key={name}><dt className="text-muted">{name}</dt>
                <dd className="font-bold tabular-nums">{value === null ? "–" : number(value)}</dd></div>)}
          </dl>
        </li>)}</ul>
      </>)}
    {identity.excludedRecords > 0 && <p className="mt-2 text-sm text-muted">
      {number(identity.excludedRecords)} report(s) with an unverified HPD building ID are not shown.
    </p>}
  </>;
}

function NeighborhoodCrime({ data }: { data: NypdNeighborhoodCrime }) {
  // Bars are drawn from the published ranges only, from the upper end of the range.
  const widest = Math.max(...data.categories.map(item => item.range.to + 1));
  return <>
    <p className="mt-2 text-sm text-muted">
      Complaints reported to the NYPD within approximately {data.radiusMeters} meters of this building, from {day(data.period.from)} to {day(data.period.to)}
      {" "}({data.period.months} whole months, by the date the complaint was reported). They describe the surrounding area, not this building.
    </p>
    <ul className="mt-3 grid gap-3" aria-label="Complaints per category">
      {data.categories.map(({ category, range }) => {
        const { label, hint } = crimeLabels[category] ?? { label: category, hint: "" };
        return <li key={category}>
          <div className="flex items-baseline justify-between gap-3">
            <span className="font-semibold">{label}</span>
            <span className="tabular-nums font-bold">{number(range.from)}–{number(range.to)}</span>
          </div>
          <div className="mt-1 h-3 rounded-full bg-line/50" aria-hidden="true">
            <div className="h-3 rounded-full bg-pine" style={{ width: `${((range.to + 1) / widest) * 100}%` }} />
          </div>
          {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}
        </li>;
      })}
    </ul>
    <Disclosure summary="What these numbers mean and do not mean">
      <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
        <li>These are complaints made to the police, not convictions and not proof that a crime happened.</li>
        <li>Complaints are counted by the date they were reported, which can be later than the date of the event.</li>
        <li>NYPD publishes approximate midblock locations. Some complaints are placed at a police station or at a nearby street instead of the real place, so counts near a station can be too high. Such complaints cannot be reliably told apart and are not removed. Complaints without a usable location are not counted.</li>
        <li>Complaints are not tied to any building, and the circle also covers parks, stations and business streets that many people pass through.</li>
        <li>Numbers are not per resident or per visitor, so they cannot be used to compare areas of different size or traffic. They follow New York State law and are not comparable to FBI figures.</li>
        <li>Only five categories are shown, as ranges of ten (for example 10–19), so a range never says whether the number is zero or small. Ranges lower the risk of identifying individual cases but do not remove it. NYPD revises its records, so figures can change.</li>
        <li>No score or judgment is given. A low number does not mean the area is safe, and a high one does not mean it is dangerous.</li>
      </ul>
    </Disclosure>
  </>;
}
