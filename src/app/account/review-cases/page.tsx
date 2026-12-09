import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { readAccountSession } from "@/lib/server/auth-account";
import { loadCaseworkQueue } from "@/lib/server/review-editor";
import { caseInput, caseReasons, complaintCategories, type CaseItem } from "@/lib/review-casework";
import { moderationReasons } from "@/lib/review-moderation";
import AccountPage from "../../account-page";
import CaseworkForm from "../../casework-form";

export const dynamic = "force-dynamic";

const actionSets: Record<string, { value: string; label: string; reasons?: string[]; check?: string }[]> = {
  reports: [
    { value: "dismissed", label: "Dismiss report", reasons: ["no_violation", "insufficient_evidence"] },
    { value: "suspended", label: "Suspend publication", reasons: ["privacy", "threats", "spam", "abuse", "conflict_of_interest", "coordination"] },
  ],
  appeals: [
    { value: "upheld", label: "Uphold decision", reasons: ["policy_applies", "insufficient_evidence"] },
    { value: "overturned", label: "Overturn and publish", reasons: ["policy_checked"] },
  ],
  responses: [
    { value: "approved", label: "Approve response", reasons: ["policy_checked"], check: "I checked this response for threats, abuse and attempts to identify the resident, including names, unit numbers, contacts and subsidy details." },
    { value: "rejected", label: "Reject response", reasons: ["privacy", "threats", "spam", "conflict_of_interest", "abuse"] },
  ],
  authority: [
    { value: "verified", label: "Verify authority", check: "I independently confirmed the organization’s link to this building and verified the applicant’s authorization through a separately sourced business contact." },
    { value: "suspended", label: "Suspend authority" },
    { value: "revoked", label: "Revoke authority" },
  ],
};
const operations: Record<string, string> = {
  reports: "decide-report", appeals: "decide-appeal", responses: "decide-response", authority: "decide-authority",
};
const labels: Record<string, string> = { reports: "Reports", appeals: "Appeals", responses: "Responses", authority: "Management authority" };
const reasonLabel = (reason: string) => caseReasons[reason] ?? moderationReasons[reason] ?? reason;

function CaseCard({ item, queue }: { item: CaseItem; queue: string }) {
  const actions = queue === "authority"
    ? actionSets.authority.filter(action => action.value !== item.status && item.status !== "revoked"
        && (action.value !== "suspended" || item.status === "verified"))
    : item.status ? [] : actionSets[queue];
  return <article className="space-y-3 rounded-xl border border-line p-4">
    <h2 className="font-semibold">Building {item.building} · {item.status ?? "Pending"}</h2>
    {item.category && <p>{item.response ? "Management response" : "Resident review"} · {complaintCategories.find(([key]) => key === item.category)?.[1]}</p>}
    {item.text && <p className="whitespace-pre-wrap wrap-anywhere">{item.text}</p>}
    {item.review_text && <p className="whitespace-pre-wrap wrap-anywhere text-muted">Resident review: {item.review_text}</p>}
    {item.statement && <p className="whitespace-pre-wrap wrap-anywhere">Appeal explanation: {item.statement}</p>}
    {item.original_reason && <p>{reasonLabel(item.original_reason)}</p>}
    {item.reason && <p>{reasonLabel(item.reason)}</p>}
    {item.decided_at && <time dateTime={item.decided_at}>Decided {item.decided_at.slice(0, 10)}</time>}
    {item.organization && <p>{item.organization} · {item.applicant_email}</p>}
    {!!item.history?.length && <ul className="text-sm text-muted">{item.history.map((entry, index) =>
      <li key={index}>{entry.status} · {entry.at.slice(0, 10)}</li>)}</ul>}
    {actions.map(action => <details key={action.value} className="text-sm">
      <summary className="cursor-pointer font-semibold text-pine">{action.label}</summary>
      <div className="mt-2">
        <CaseworkForm operation={operations[queue]} target={item.id} button="Record decision">
          <input type="hidden" name="result" value={action.value} />
          {action.reasons && <label className="block">Reason
            <select name="reason" required defaultValue={action.reasons.length === 1 ? action.reasons[0] : ""} className={caseInput}>
              <option value="" disabled>Choose a reason</option>
              {action.reasons.map(reason => <option key={reason} value={reason}>{reasonLabel(reason)}</option>)}
            </select>
          </label>}
          {action.check && <label className="flex gap-2"><input type="checkbox" name="checked" required />{action.check}</label>}
          {action.value === "overturned" && <label className="flex gap-2"><input type="checkbox" name="independent" />Include in the rating if eligible and independent.</label>}
        </CaseworkForm>
      </div>
    </details>)}
  </article>;
}

const href = (queue: string, page: number) => `/account/review-cases?queue=${queue}&page=${page}`;

export default async function ReviewCases({ searchParams }: PageProps<"/account/review-cases">) {
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session || session.policy.method !== "totp") notFound();
  const queues = [
    ...(session.policy.permissions.includes("moderation.queue") ? ["reports", "appeals", "responses"] : []),
    ...(session.policy.permissions.includes("accounts.manage") ? ["authority"] : []),
  ];
  const query = await searchParams;
  if (!queues.length) notFound();
  const queue = queues.find(name => name === query.queue) ?? queues[0];
  const page = typeof query.page === "string" && /^[1-9][0-9]{0,3}$/.test(query.page) ? Number(query.page) : 1;
  const items = await loadCaseworkQueue(session.session.id, queue, page).catch(() => null);
  return <AccountPage title="Review cases">
    <nav aria-label="Case queues" className="mt-4 flex flex-wrap gap-3">
      {queues.map(name => <Link key={name} href={href(name, 1)} prefetch={false} aria-current={name === queue ? "page" : undefined} className="text-sm font-semibold text-pine underline">{labels[name]}</Link>)}
    </nav>
    <div className="mt-5 space-y-4">
      {!items ? <p>Cases are temporarily unavailable.</p> : !items.length ? <p>No cases on this page.</p> :
        items.slice(0, 20).map(item => <CaseCard key={item.id} item={item} queue={queue} />)}
    </div>
    <nav aria-label="Case pages" className="mt-5 flex gap-4 text-sm text-pine">
      {page > 1 && <Link href={href(queue, page - 1)} prefetch={false} className="underline">Previous page</Link>}
      {items && items.length > 20 && page < 9999 && <Link href={href(queue, page + 1)} prefetch={false} className="underline">Next page</Link>}
    </nav>
  </AccountPage>;
}
