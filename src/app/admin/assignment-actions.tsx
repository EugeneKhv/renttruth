"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AssignmentCase } from "@/lib/server/staff-console";
import { authRequest } from "../auth-client";

const primary = "min-h-11 rounded-lg bg-pine px-4 py-2 text-sm font-semibold text-white disabled:opacity-50";
const secondary = "min-h-11 rounded-lg border border-line px-4 py-2 text-sm font-semibold text-pine disabled:opacity-50";
const field = "min-h-11 w-full min-w-0 rounded-lg border border-line bg-white px-3";
const stages = { submitted: "Submitted", needs_more: "More evidence requested", approved: "Approved", suspended: "Suspended" };
const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
type Change = { item: AssignmentCase; reviewer: string | null; reason: string };

export default function AssignmentActions({ rows, authorized }: {
  rows: AssignmentCase[]; authorized: boolean;
}) {
  const router = useRouter();
  const [confirmed, setConfirmed] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [change, setChange] = useState<Change | null>(null);
  const [notice, setNotice] = useState("");
  const confirmation = useRef<HTMLElement>(null);
  const mayChange = confirmed ?? authorized;

  useEffect(() => {
    if (change) confirmation.current?.focus();
  }, [change]);

  async function confirmIdentity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const fields = new FormData(event.currentTarget);
    event.currentTarget.reset();
    setPending(true);
    setNotice("");
    try {
      const result = await authRequest("staff-assignment-reauth", {
        password: String(fields.get("password") ?? ""), code: String(fields.get("code") ?? ""),
      });
      if (result.ok) setConfirmed(true);
      setNotice(result.message);
    } finally {
      setPending(false);
    }
  }

  async function save() {
    if (!change || pending) return;
    setPending(true);
    setNotice("");
    try {
      const response = await fetch("/api/residency/assignment", {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ caseId: change.item.case_id, revision: change.item.revision,
          reviewer: change.reviewer, reason: change.reason }),
      });
      const result = await response.json();
      setNotice(result.message);
      if (result.reauthRequired || response.status === 401) setConfirmed(false);
      if (response.ok || [401, 403, 409].includes(response.status)) router.refresh();
    } catch {
      setNotice("The assignment result could not be confirmed. The queue has been refreshed.");
      router.refresh();
    } finally {
      setChange(null);
      setPending(false);
    }
  }

  return <>
    {rows.length > 0 && !mayChange && <form method="post" action="/api/auth/staff-assignment-reauth"
      onSubmit={confirmIdentity} className="grid max-w-md gap-3 rounded-xl border border-line bg-paper p-4">
      <p className="text-sm">Confirm your password and authenticator code to change assignments for five minutes.</p>
      <label className="grid gap-1 text-sm font-semibold">Password
        <input name="password" type="password" autoComplete="current-password" maxLength={128} required className={field} />
      </label>
      <label className="grid gap-1 text-sm font-semibold">Authenticator code
        <input name="code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" required className={field} />
      </label>
      <button disabled={pending} className={primary}>{pending ? "Confirming…" : "Confirm identity"}</button>
    </form>}
    {notice && <p role="status" className="rounded-lg border border-line bg-paper p-3 text-sm">{notice}</p>}
    {change && <section ref={confirmation} tabIndex={-1} aria-label="Confirm assignment change"
      className="space-y-3 rounded-xl border border-pine bg-mint p-4">
      <h2 className="font-semibold">Confirm assignment change</h2>
      <p className="wrap-anywhere text-sm">
        {change.reviewer === null ? "Remove the current assignment" :
          (change.item.assigned ? "Reassign to " : "Assign to ") + change.item.candidates.find(item => item.id === change.reviewer)?.email}
        {" for "}{change.item.address ?? "this case"}{change.item.bin && " · BIN " + change.item.bin}.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primary} disabled={pending} onClick={() => void save()}>
          {pending ? "Saving…" : "Confirm change"}
        </button>
        <button type="button" className={secondary} disabled={pending} onClick={() => setChange(null)}>Cancel</button>
      </div>
    </section>}
    {rows.map(item => {
      const days = item.age_days;
      return <article key={item.case_id + ":" + item.revision} className="space-y-3 rounded-xl border border-line p-4 text-sm">
        <h2 className="wrap-anywhere font-semibold">{item.address ?? "Address unavailable"}</h2>
        <p className="text-muted">BIN {item.bin ?? "unavailable"} · {item.kind === "appeal" ? "Appeal" : "Initial verification"}
          {" · Case "}{item.case_id.slice(0, 8)}</p>
        <p>{stages[item.stage]} · {days} {days === 1 ? "day" : "days"} open · <time dateTime={new Date(item.opened_at).toISOString()}>
          {date.format(new Date(item.opened_at))}
        </time></p>
        {item.assigned && <p className="wrap-anywhere">{item.reviewer_email ? "Reviewer: " + item.reviewer_email : "Current reviewer is no longer eligible."}</p>}
        {item.candidates.length === 0 && <p className="text-muted">No eligible reviewers are available.</p>}
        {(item.candidates.length > 0 || item.assigned) && <form className="grid max-w-lg gap-3" method="post"
          action="/api/residency/assignment" onSubmit={event => {
            event.preventDefault();
            if (!mayChange) return;
            const fields = new FormData(event.currentTarget);
            const selected = String(fields.get("reviewer") ?? "");
            setChange({ item, reviewer: selected === ":remove" ? null : selected, reason: String(fields.get("reason")) });
          }}>
          <fieldset className="grid min-w-0 gap-2" disabled={pending || change !== null}>
            <div className="grid min-w-0 gap-1 font-semibold">
              <label htmlFor={"reviewer-" + item.case_id}>Assignment change</label>
              <select id={"reviewer-" + item.case_id} name="reviewer" defaultValue="" required className={field}>
                <option value="" disabled>Choose an action</option>
                {item.candidates.map(candidate => <option key={candidate.id} value={candidate.id}>
                  {item.assigned ? "Reassign to " : "Assign to "}{candidate.email}
                </option>)}
                {item.assigned && <option value=":remove">Remove assignment</option>}
              </select>
            </div>
            <div className="grid min-w-0 gap-1 font-semibold">
              <label htmlFor={"reason-" + item.case_id}>Reason</label>
              <select id={"reason-" + item.case_id} name="reason" defaultValue="" required className={field}>
                <option value="" disabled>Choose a reason</option>
                <option value="operator">Routine assignment</option>
                <option value="workload">Workload or availability</option>
                <option value="conflict">Conflict of interest</option>
              </select>
            </div>
            <button className={secondary} disabled={!mayChange}>Review change</button>
          </fieldset>
        </form>}
      </article>;
    })}
  </>;
}
