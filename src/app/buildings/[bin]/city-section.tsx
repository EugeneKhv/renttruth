"use client";

import { useEffect, useState, type ReactNode } from "react";
import { LoadQueue, type QueueState } from "@/lib/load-queue";
import type { BlockEnvelope } from "@/lib/server/city-data/contract";
import { day, Provenance, useBlock } from "./housing-panel";

/** At most this many sections load at once on one page; the others wait for their turn. */
export const pageLoadLimit = 2;

/** One independently loaded section: its button, its place in the page queue, its failure, its provenance. */
export function LoadSection({ bin, block, title, action, initial, queue, body, level = 3, notApplicable, onEnvelope, failureNote }: {
  bin: string; block: string; title: string; action: string; initial: BlockEnvelope | null; queue: LoadQueue;
  body: (envelope: BlockEnvelope) => ReactNode; level?: 3 | 4; notApplicable?: string;
  /** Called with every new answer, so that other parts of the page (the map) reuse it instead of asking the source again. */
  onEnvelope?: (block: string, envelope: BlockEnvelope) => void;
  /** Said next to a failure: what the failure does not mean (for example "no flood risk"). */
  failureNote?: string;
}) {
  const state = useBlock(bin, block, initial);
  const answer = state.envelope;
  useEffect(() => { if (answer?.data != null) onEnvelope?.(block, answer); }, [answer, block, onEnvelope]);
  const [turn, setTurn] = useState<QueueState>({ phase: "idle" });
  const { envelope, loading, failure } = state;
  const needsLoad = !envelope?.data || envelope.status === "stale";
  const Heading = level === 3 ? "h3" : "h4";
  return (
    <div className={level === 3 ? "mt-6 border-t border-line pt-4" : "mt-4"} aria-busy={loading}>
      <Heading className={level === 3 ? "display text-xl" : "text-lg font-semibold"}>{title}</Heading>
      {needsLoad && turn.phase !== "queued" && <button type="button" className="mt-2 ui-secondary" disabled={loading || turn.phase !== "idle"}
        onClick={() => queue.request({ key: block, run: signal => state.load(signal), onState: setTurn })}>
        {loading ? "Loading…" : failure ? "Try again" : envelope?.status === "stale" ? "Refresh" : action}
      </button>}
      {turn.phase === "queued" && <div className="mt-2 flex flex-wrap items-center gap-3">
        <p className="text-sm text-muted">
          Waiting for its turn: {turn.ahead} section{turn.ahead === 1 ? "" : "s"} ahead. At most {pageLoadLimit} sections load at a time.
        </p>
        <button type="button" className="ui-secondary" onClick={() => queue.cancel(block)}>Cancel</button>
      </div>}
      <p role="status" className="sr-only">{turn.phase === "queued" ? `${title} is waiting for its turn`
        : loading ? `Loading ${title}` : envelope?.data ? `${title} shown` : ""}</p>
      {failure && <p role="alert" className="mt-2 ui-notice">{failure}{failureNote && <> {failureNote}</>}</p>}
      {envelope?.status === "not_applicable" && <p className="mt-2 text-sm text-muted">
        {notApplicable ?? "These records cannot be matched to this building or tax lot with certainty."}
      </p>}
      {envelope?.data != null && <>
        {envelope.status === "stale" && <p className="mt-2 ui-notice">
          This is an older copy, retrieved {day(envelope.retrievedAt)}.
        </p>}
        {envelope.coverage.state === "partial" && <p className="mt-2 ui-notice">
          Incomplete: the source holds more records than could be processed. Treat counts as minimums.
        </p>}
        {body(envelope)}
        <Provenance envelope={envelope} />
      </>}
    </div>
  );
}

