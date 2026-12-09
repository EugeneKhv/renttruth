"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { moderationReasons, moderationStatuses, type ModerationEvent, type ModerationItem } from "@/lib/review-moderation";
import { reviewIndicators } from "@/lib/reviews";

const field = "block w-full rounded-xl border border-line bg-white px-3 py-2";
const button = "min-h-11 rounded-xl border border-line px-3 py-2 font-semibold text-pine disabled:opacity-50";

function send(operation: string, data: object) {
  return fetch("/api/reviews/" + operation, { method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

export default function ModerationCard({ item }: { item: ModerationItem }) {
  const router = useRouter();
  const [selection, setSelection] = useState("");
  const [history, setHistory] = useState<ModerationEvent[] | null>(null);
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const approvable = item.status === "pending";
  const count = item.scores.filter(score => score !== null).length;
  const reasons = Object.entries(moderationReasons).filter(([key]) => key !== "policy_checked" && key !== "author_request");

  async function showHistory() {
    setPending(true);
    try {
      const response = await send("history", { reviewId: item.review_id });
      const value = await response.json();
      if (response.ok) setHistory(value.history);
      else setNotice(value.message);
    } catch { setNotice("History could not be loaded."); }
    finally { setPending(false); }
  }

  async function record(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true);
    setNotice("");
    try {
      const response = await send("moderate", {
        revisionId: item.revision_id, action: selection,
        reason: selection === "approved" ? "policy_checked" : fields.get("reason"),
        checked: fields.has("checked"), independent: fields.has("independent"),
      });
      const value = await response.json();
      setNotice(value.message);
      if (response.ok) {
        setHistory(null);
        router.refresh();
      }
    } catch { setNotice("The decision could not be recorded."); }
    finally { setPending(false); }
  }

  return <article className="space-y-3 rounded-xl border border-line p-4 text-sm">
    <h2 className="display break-words text-xl">{item.address || "Building " + (item.bin ?? "unavailable")}</h2>
    <p className="text-muted">Revision {item.revision_number} · {moderationStatuses[item.status]} · {new Date(item.submitted_at).toISOString().slice(0,10)}</p>
    <p className="whitespace-pre-wrap break-words">{item.body}</p>
    <details>
      <summary className="cursor-pointer text-pine">Ratings ({count} entered{item.rating_admitted ? ", counted" : ""})</summary>
      <dl className="mt-2 grid gap-2 sm:grid-cols-2">
        {reviewIndicators.map(({ id, label }) => <div key={id}><dt>{label}</dt><dd className="font-semibold">{item.scores[id - 1] ?? "Skipped"}</dd></div>)}
      </dl>
    </details>
    <button type="button" className={button} disabled={pending}
      onClick={() => { if (history) setHistory(null); else void showHistory(); }}>
      {history ? "Hide decision history" : "View decision history"}
    </button>
    {history && (history.length ? <ol className="space-y-2">
      {history.map(event => <li key={event.event_id} className="break-words">
        <p>{moderationStatuses[event.action]} · Revision {event.revision_number}</p>
        <p className="text-muted">{event.decided_at} · {event.staff_id ? "Staff " + event.staff_id : "No staff identifier"}</p>
        <p>{moderationReasons[event.reason_code] ?? event.reason_code}</p>
      </li>)}
    </ol> : <p>No decisions recorded.</p>)}
    {(approvable || item.published) && <form onSubmit={record} className="space-y-3 border-t border-line pt-3">
      <label className="block">Decision
        <select className={field} required value={selection} onChange={event => setSelection(event.target.value)}>
          <option value="">Choose an action</option>
          {approvable && <><option value="approved">Approve</option><option value="changes_requested">Request changes</option><option value="rejected">Reject</option></>}
          {item.published && <option value="suspended">Suspend publication</option>}
        </select>
      </label>
      {selection === "approved" ? <>
        <label className="flex gap-2"><input name="checked" type="checkbox" required />
          I checked for personal information, threats, abuse, spam, conflicts of interest and signs of coordination.
        </label>
        {count >= 5 && <label className="flex gap-2"><input name="independent" type="checkbox" />
          Count this review toward the rating if its existing independence group has a free vote.
        </label>}
      </> : selection && <label className="block">Reason
        <select className={field} name="reason" required defaultValue="">
          <option value="">Choose a policy reason</option>
          {reasons.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>}
      <p className="text-muted">A low score, criticism or a landlord’s disagreement is not grounds for rejection.</p>
      <button className={button} disabled={pending || !selection}>Record decision</button>
    </form>}
    <p role="status" className="text-pine">{notice}</p>
  </article>;
}
