import Link from "next/link";
import { loadAssignmentHistory, loadAssignmentQueue } from "@/lib/server/staff-console";
import AssignmentActions from "./assignment-actions";
import { ConsolePager, consoleHref, FilterSelect, option, pageNumber, pageSize } from "./console-filters";

const path = "/admin/residency-assignments";
const views = { unassigned: "Unassigned", assigned: "Assigned", history: "History" };
const kinds = { any: "All case types", initial: "Initial verification", appeal: "Appeal" };
const stages = { any: "All case statuses", submitted: "Submitted", needs_more: "More evidence requested", approved: "Approved", suspended: "Suspended" };
const actions = { any: "All actions", assign: "Reviewer assigned", reassign: "Reviewer reassigned",
  unassign: "Assignment removed", recuse: "Reviewer recused" };
const reasons: Record<string, string> = {
  operator: "Routine assignment", workload: "Workload or availability", conflict: "Conflict of interest",
  personal: "Personal conflict", business: "Business conflict", account_restricted: "Account restricted",
  migration: "Assignment migration", recovery: "Database recovery", access_revoked: "Verification access revoked",
};
const time = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export default async function ResidencyAssignments({ sessionId, authorized, query }: {
  sessionId: string; authorized: boolean;
  query: { view?: unknown; kind?: unknown; stage?: unknown; action?: unknown; page?: unknown };
}) {
  const view = option(query.view, views, "unassigned");
  const kind = option(query.kind, kinds);
  const stage = option(query.stage, stages);
  const action = option(query.action, actions);
  const page = pageNumber(query.page);
  const history = view === "history";
  const records = history ? await loadAssignmentHistory(sessionId, action, page).catch(() => null) : null;
  const queue = history ? null : await loadAssignmentQueue(sessionId, view, kind, stage, page).catch(() => null);
  const rows = records ?? queue;

  return <div className="mt-5 space-y-4">
    <nav aria-label="Assignment views" className="flex flex-wrap gap-2">
      {Object.entries(views).map(([value, label]) => <Link key={value} prefetch={false} href={consoleHref(path, { view: value })}
        aria-current={view === value ? "page" : undefined}
        className="inline-flex min-h-11 items-center rounded-xl border border-line px-3 text-sm font-semibold text-pine aria-[current=page]:bg-pine aria-[current=page]:text-white">
        {label}
      </Link>)}
    </nav>
    <form action={path} className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="view" value={view} />
      {history ? <FilterSelect key={action} name="action" label="Action" selected={action} labels={actions} /> : <>
        <FilterSelect key={kind} name="kind" label="Case type" selected={kind} labels={kinds} />
        <FilterSelect key={stage} name="stage" label="Case status" selected={stage} labels={stages} />
      </>}
      <button className="min-h-11 rounded-lg bg-pine px-4 text-sm font-semibold text-white">Apply filters</button>
    </form>
    {rows === null ? <p role="alert">Assignments are temporarily unavailable.</p> :
      rows.length === 0 ? <p>{history ? "No assignment history matches these filters." : "No cases match these filters."}</p> : null}
    {queue && <AssignmentActions key={[view, kind, stage, page].join(":")} rows={queue.slice(0, pageSize)}
      authorized={authorized} />}
    {records && records.length > 0 && <ol className="space-y-3">
      {records.slice(0, pageSize).map((event, index) => <li key={index} className="space-y-2 rounded-xl border border-line p-4 text-sm">
        <h2 className="font-semibold">{actions[event.action]}</h2>
        <p className="text-muted"><time dateTime={event.occurred_at.toISOString()}>{time.format(event.occurred_at)} UTC</time>
          {event.bin && " · BIN " + event.bin}{event.case_id && " · Case " + event.case_id.slice(0, 8)}</p>
        <p>{reasons[event.reason] ?? "Recorded by the service"}</p>
        {event.actor_email && <p className="wrap-anywhere">Recorded by {event.actor_email}</p>}
        {event.reviewer_email && <p className="wrap-anywhere">Reviewer {event.reviewer_email}</p>}
        {event.prior_reviewer_email && <p className="wrap-anywhere">Previous reviewer {event.prior_reviewer_email}</p>}
      </li>)}
    </ol>}
    {rows && <ConsolePager path={path} filters={history ? { view, action } : { view, kind, stage }}
      page={page} more={rows.length > pageSize} />}
  </div>;
}
