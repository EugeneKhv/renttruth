"use client";

import { useRef, useState, type ReactNode } from "react";
import { complaintCategoryLabels, openStatusLabels } from "@/lib/hpd-labels";
import type { BlockEnvelope } from "@/lib/server/city-data/contract";
import type { HpdComplaints } from "@/lib/server/city-data/hpd-complaints";
import type { ClassCounts, HpdViolations, ViolationGroup } from "@/lib/server/city-data/hpd-violations";

type Slot<Data> = { initial: BlockEnvelope | null } & { data?: Data };
type State = { envelope: BlockEnvelope | null; loading: boolean; failure: string | null };

const classRows = [
  { id: "C", label: "Class C", hint: "Immediately hazardous" },
  { id: "B", label: "Class B", hint: "Hazardous" },
  { id: "A", label: "Class A", hint: "Non-hazardous" },
] as const;
/** Longest list shown at once; the rest is summarized by category. */
const listLimit = 40;

export const dayFormat = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
export const day = (value: string | null) => value ? dayFormat.format(new Date(value.slice(0, 10) + "T00:00:00Z")) : "Unknown";
export const number = (value: number) => value.toLocaleString("en-US");
const sum = (counts: ClassCounts) => counts.A + counts.B + counts.C + counts.unknown;

const failures: Record<string, string> = {
  source_error: "City data could not be retrieved right now.",
  busy: "The service is busy. Please try again in a moment.",
  limited: "The request limit has been reached. Please try again later.",
};

export function useBlock(bin: string, block: string, initial: BlockEnvelope | null) {
  const [state, setState] = useState<State>({ envelope: initial, loading: false, failure: null });
  const inFlight = useRef(false);
  /** One request at a time per block; an aborted request (the visitor left or cancelled) is not a failure. */
  async function load(signal?: AbortSignal) {
    if (inFlight.current) return;
    inFlight.current = true;
    setState(current => ({ ...current, loading: true, failure: null }));
    try {
      const response = await fetch(`/api/buildings/${bin}/blocks/${block}`, { method: "POST", signal });
      const body = await response.json() as BlockEnvelope | { error: string };
      if (!("block" in body)) {
        setState(current => ({ ...current, loading: false,
          failure: failures[response.status === 429 ? "limited" : "source_error"] }));
        return;
      }
      setState({ envelope: body, loading: false,
        failure: body.status === "unavailable" ? failures[body.coverage.reason ?? ""] ?? failures.source_error : null });
    } catch {
      setState(current => ({ ...current, loading: false, failure: signal?.aborted ? null : failures.source_error }));
    } finally {
      inFlight.current = false;
    }
  }
  return { ...state, load };
}

export type Block = ReturnType<typeof useBlock>;
const needsLoad = (block: Block) => !block.envelope?.data || block.envelope.status === "stale";

export function HousingPanel({ bin, violations, complaints }: {
  bin: string; violations: Slot<never> | null; complaints: Slot<never> | null;
}) {
  const violationBlock = useBlock(bin, "hpd-violations", violations?.initial ?? null);
  const complaintBlock = useBlock(bin, "hpd-complaints", complaints?.initial ?? null);
  if (!violations && !complaints) return null;
  const blocks = [violations && violationBlock, complaints && complaintBlock].filter(block => block !== null);
  const pending = blocks.filter(needsLoad);
  const loading = blocks.some(block => block.loading);

  return (
    <section aria-labelledby="housing-conditions" className="mt-8 ui-card p-5 sm:p-7">
      <h2 id="housing-conditions" className="display scroll-mt-4 text-2xl">Housing Conditions</h2>
      <p className="mt-2 text-sm text-muted">
        Records of the NYC Department of Housing Preservation and Development (HPD). They are
        separate from resident reviews and ratings on this page.
      </p>
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer py-2 font-semibold text-pine">How complaints differ from violations</summary>
        <p className="mt-1">
          A <strong>complaint</strong> is a report made to the City about a problem. It is not proof
          that the problem exists, and a closed complaint does not mean the problem was fixed.
        </p>
        <p className="mt-2">
          A <strong>violation</strong> is issued by HPD, in most cases after an inspection. A closed
          violation is not necessarily a repaired one: HPD data does not state why it was closed.
        </p>
      </details>
      {pending.length > 0 && (
        <button type="button" className="mt-3 ui-secondary" disabled={loading}
          onClick={() => pending.forEach(block => void block.load())}>
          {loading ? "Loading HPD records…" : pending.some(block => block.failure) ? "Try again"
            : pending.some(block => block.envelope?.status === "stale") ? "Refresh HPD records" : "Show HPD records"}
        </button>
      )}
      <p role="status" className="sr-only">
        {loading ? "Loading HPD records" : blocks.every(block => block.envelope?.data) ? "HPD records shown" : ""}
      </p>
      {violations && <BlockSection title="Violations" block={violationBlock}>
        {(envelope) => <Violations envelope={envelope} data={envelope.data as HpdViolations} />}
      </BlockSection>}
      {complaints && <BlockSection title="Resident complaints to HPD" block={complaintBlock}>
        {(envelope) => <Complaints envelope={envelope} data={envelope.data as HpdComplaints} />}
      </BlockSection>}
    </section>
  );
}

function BlockSection({ title, block, children }: {
  title: string; block: Block; children: (envelope: BlockEnvelope) => ReactNode;
}) {
  const { envelope, loading, failure } = block;
  return (
    <div className="mt-6 border-t border-line pt-4" aria-busy={loading}>
      <h3 className="display text-xl">{title}</h3>
      {failure && <p role="alert" className="mt-2 ui-notice">{failure}</p>}
      {envelope?.data ? <>
        {envelope.status === "stale" && <p className="mt-2 ui-notice">
          This is an older copy, retrieved {day(envelope.retrievedAt)}.
        </p>}
        {envelope.coverage.state === "partial" && <p className="mt-2 ui-notice">
          Incomplete: HPD holds more records than could be processed. Treat counts as minimums.
        </p>}
        {children(envelope)}
        <Provenance envelope={envelope} />
      </> : envelope?.status === "not_applicable" ? <p className="mt-2 text-sm text-muted">
        HPD records cannot be matched to this building.
      </p> : !failure && <p className="mt-2 text-sm text-muted">
        {loading ? "Loading…" : "Not loaded yet."}
      </p>}
    </div>
  );
}

function Identity({ identity }: { identity: HpdViolations["identity"] }) {
  return <>
    {identity.state === "no_hpd_record" && <p className="mt-2 ui-notice">
      HPD lists no building under this identification number, so no counts can be shown. This
      does not mean the building has no problems.
    </p>}
    {identity.state === "conflict" && <p className="mt-2 ui-notice">
      HPD places this building identification number on a different tax lot. Records are not
      attributed to this building until the identifiers agree.
    </p>}
    {identity.excludedRecords > 0 && <p className="mt-2 text-sm text-muted">
      {number(identity.excludedRecords)} record(s) with an unverified HPD building ID are not counted.
    </p>}
  </>;
}

function Stat({ label, hint, value }: { label: string; hint: string; value: number }) {
  return <div className="rounded-xl border border-line p-3">
    <dt className="text-sm font-semibold">{label}<span className="block font-normal text-muted">{hint}</span></dt>
    <dd className="mt-1 text-2xl font-bold tabular-nums">{number(value)}</dd>
  </div>;
}

export function Table({ caption, head, rows }: { caption: string; head: string[]; rows: Array<[string, ...number[]]> }) {
  return <table className="mt-3 ui-table text-sm">
    <caption className="text-left font-semibold">{caption}</caption>
    <thead><tr className="border-b border-line">
      {head.map((cell, index) => <th key={cell} scope="col"
        className={`py-2 font-semibold ${index ? "w-20 text-right" : ""}`}>{cell}</th>)}
    </tr></thead>
    <tbody>{rows.map(([label, ...values]) => <tr key={label} className="border-b border-line">
      <th scope="row" className="py-2 pr-2 font-normal wrap-anywhere">{label}</th>
      {values.map((value, index) => <td key={index} className="py-2 text-right tabular-nums">{number(value)}</td>)}
    </tr>)}</tbody>
  </table>;
}

export function Disclosure({ summary, children }: { summary: string; children: ReactNode }) {
  return <details className="mt-3">
    <summary className="cursor-pointer rounded-lg py-2 font-semibold text-pine">{summary}</summary>
    {children}
  </details>;
}

function GroupList({ groups }: { groups: ViolationGroup[] }) {
  return <>
    <ul className="mt-2 text-sm">
      {groups.slice(0, listLimit).map((group, index) => (
        <li key={index} className="border-t border-line py-2">
          <p className="font-semibold wrap-anywhere">{group.description ?? group.category}</p>
          <p className="text-muted">
            {group.class === "I" ? "Information notice" : group.class === "unknown" ? "Class not recognized" : `Class ${group.class}`}
            {" · "}{group.category}{" · "}{number(group.count)} violation(s){" · inspected "}
            {group.firstInspected === group.lastInspected ? day(group.lastInspected)
              : `${day(group.firstInspected)} to ${day(group.lastInspected)}`}
          </p>
        </li>
      ))}
    </ul>
    {groups.length > listLimit && <p className="text-sm text-muted">
      Showing {listLimit} of {number(groups.length)} kinds of violation; classes are listed from C to A.
    </p>}
  </>;
}

function categoryRows(groups: ViolationGroup[]) {
  const totals = new Map<string, [number, number]>();
  for (const group of groups) {
    if (group.class === "I") continue;
    const found = totals.get(group.category) ?? [0, 0];
    found[group.state === "open" ? 0 : 1] += group.count;
    totals.set(group.category, found);
  }
  return [...totals].sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1])
    .map(([category, [open, closed]]): [string, number, number] => [category, open, closed]);
}

function Violations({ envelope, data }: { envelope: BlockEnvelope; data: HpdViolations }) {
  const { totals, groups, lotOnly } = data;
  const open = groups.filter(group => group.state === "open");
  const closed = groups.filter(group => group.state === "closed");
  const since = day(envelope.coverage.from);
  return <>
    <Identity identity={data.identity} />
    {totals && <>
      <p className="mt-2">
        <strong className="text-2xl tabular-nums">{number(sum(totals.open))}</strong> open violation(s),
        counted regardless of age.
      </p>
      <dl className="mt-3 grid gap-3 sm:grid-cols-3">
        {classRows.map(({ id, label, hint }) => <Stat key={id} label={label} hint={hint} value={totals.open[id]} />)}
      </dl>
      {totals.open.unknown > 0 && <p className="mt-2 text-sm">Class not recognized: {number(totals.open.unknown)}</p>}
      <p className="mt-2 text-sm text-muted">
        Information notices (class I), counted separately: {number(totals.open.I)} open,{" "}
        {number(totals.closed.I)} closed since {since}.
      </p>
      {totals.openStatuses.length > 0 && <Disclosure summary="Status of open violations">
        <Table caption="Open violations by current HPD status" head={["Status", "Count"]}
          rows={totals.openStatuses.map(({ status, count }) => [openStatusLabels[status] ?? openStatusLabels.unknown, count])} />
      </Disclosure>}
      <Disclosure summary={`Closed since ${since}: ${number(sum(totals.closed))}`}>
        <p className="mt-1 text-sm text-muted">
          Closed or dismissed does not mean repaired. HPD data does not say whether the City
          confirmed a correction or removed the violation administratively. An owner
          certification is the owner’s own statement.
        </p>
        <Table caption="What is known about closed violations" head={["Record", "Count"]} rows={[
          ["Closed after the owner certified a correction", totals.closedOutcomes.closed_after_certification],
          ["Closed with no owner certification on record", totals.closedOutcomes.closed_without_certification],
          ["Dismissed by HPD; reason not stated", totals.closedOutcomes.dismissed],
          ["Another status; outcome unknown", totals.closedOutcomes.other_status],
        ]} />
        <Table caption="Closed violations by class" head={["Class", "Count"]}
          rows={classRows.map(({ id, label, hint }) => [`${label}: ${hint.toLowerCase()}`, totals.closed[id]])} />
        {totals.closedByYear.length > 0 && <Table caption="Closed violations by year closed" head={["Year", "Count"]}
          rows={totals.closedByYear.map(({ year, count }) => [String(year), count])} />}
      </Disclosure>
      {groups.length > 0 && <Disclosure summary="Violations by category">
        <Table caption="Classes A, B and C by HPD order category" head={["Category", "Open", "Closed"]}
          rows={categoryRows(groups)} />
      </Disclosure>}
      {open.length > 0 && <Disclosure summary="Details of open violations"><GroupList groups={open} /></Disclosure>}
      {closed.length > 0 && <Disclosure summary="Details of closed violations"><GroupList groups={closed} /></Disclosure>}
    </>}
    {lotOnly && lotOnly.open + lotOnly.closed > 0 && <p className="mt-3 ui-notice">
      <strong>Tax lot only:</strong> {number(lotOnly.open)} open and {number(lotOnly.closed)} closed record(s)
      name this tax lot but no building. They are not included above.
    </p>}
  </>;
}

function Complaints({ envelope, data }: { envelope: BlockEnvelope; data: HpdComplaints }) {
  const { totals, lotOnly } = data;
  return <>
    <Identity identity={data.identity} />
    {totals && <>
      <p className="mt-2">
        <strong className="text-2xl tabular-nums">{number(totals.complaints)}</strong> complaint(s) received from{" "}
        {day(envelope.coverage.from)} to {day(envelope.coverage.to)}. Records HPD marks as duplicates are excluded.
      </p>
      {totals.complaints > 0 && <>
        <p className="mt-1 text-sm text-muted">
          HPD status: {number(totals.byStatus.open)} open, {number(totals.byStatus.closed)} closed
          {totals.byStatus.unknown > 0 && `, ${number(totals.byStatus.unknown)} not recognized`}.
          Closed does not mean the problem was fixed.
        </p>
        <Table caption="Complaints by year received" head={["Year", "Count"]}
          rows={totals.byYear.map(({ year, count }) => [String(year), count])} />
        <Disclosure summary="Complaints by category">
          <p className="mt-1 text-sm text-muted">
            One complaint can report several problems, so category counts can add up to more than
            the number of complaints.
          </p>
          <Table caption="Complaints by category" head={["Category", "Count"]}
            rows={totals.byCategory.map(({ category, count }) =>
              [complaintCategoryLabels[category] ?? complaintCategoryLabels.unrecognized, count])} />
        </Disclosure>
      </>}
    </>}
    {lotOnly !== null && lotOnly > 0 && <p className="mt-3 ui-notice">
      <strong>Tax lot only:</strong> {number(lotOnly)} complaint(s) name this tax lot but no building.
      They are not included above.
    </p>}
  </>;
}

export function Provenance({ envelope }: { envelope: BlockEnvelope }) {
  return <p className="mt-3 text-sm text-muted">
    Source:{" "}
    {envelope.source.datasets.map(({ id, label, url }, index) => <span key={id}>
      {index > 0 && "; "}
      <a href={url} className="font-semibold text-pine underline underline-offset-4">{label}</a>
    </span>)}
    {" · "}{envelope.sourceUpdatedAt ? `Source data updated ${day(envelope.sourceUpdatedAt)}` : "Source update date unavailable"}
    {" · "}Retrieved {day(envelope.retrievedAt)}
    {envelope.coverage.from && ` · Statistics period ${day(envelope.coverage.from)} to ${day(envelope.coverage.to)}`}
    {" · "}Block version {envelope.version}
    {envelope.source.aggregation && ` · ${envelope.source.aggregation}`}
  </p>;
}
