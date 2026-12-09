import Link from "next/link";
import type { Permission } from "@/lib/server/auth-access";
import type { QueueMetric } from "@/lib/server/monitoring-types";
import { loadMyAssignmentMetrics } from "@/lib/server/residency";
import { loadReviewQueueMetrics } from "@/lib/server/review-editor";
import { loadDistributionMetrics } from "@/lib/server/staff-console";

const definitions = {
  reviews: ["Reviews awaiting moderation", "/admin/review-moderation"],
  reports: ["Open complaints", "/admin/complaints"],
  appeals: ["Open review appeals", "/admin/appeals"],
  responses: ["Management replies awaiting moderation", "/admin/management-replies"],
  authority: ["Pending representative requests", "/admin/representatives"],
  unassigned: ["Unassigned residency cases", "/admin/residency-assignments"],
  assigned: ["Assigned residency cases", "/admin/residency-assignments?view=assigned"],
  my_assigned: ["My assigned residency cases", "/admin/residency-verification"],
} as const;

type Metric = keyof typeof definitions;
const counts = new Intl.NumberFormat("en-US");
const timestamp = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function age(then: Date, now: Date) {
  const minutes = Math.max(0, Math.floor((now.getTime() - then.getTime()) / 60_000));
  if (minutes < 1) return "Less than a minute";
  if (minutes < 60) return minutes + " min";
  if (minutes < 1440) return Math.floor(minutes / 60) + " hr " + minutes % 60 + " min";
  return Math.floor(minutes / 1440) + " d " + Math.floor(minutes % 1440 / 60) + " hr";
}

export default async function QueueOverview({ sessionId, permissions }: { sessionId: string; permissions: Permission[] }) {
  const sources: { keys: Metric[]; load: () => Promise<QueueMetric[]> }[] = [];
  if (permissions.includes("moderation.queue")) {
    sources.push({ keys: ["reviews", "reports", "appeals", "responses"], load: () => loadReviewQueueMetrics(sessionId, "moderation") });
  }
  if (permissions.includes("accounts.manage")) {
    sources.push({ keys: ["authority"], load: () => loadReviewQueueMetrics(sessionId, "authority") });
  }
  if (permissions.includes("residency.assign")) {
    sources.push({ keys: ["unassigned", "assigned"], load: () => loadDistributionMetrics(sessionId) });
  }
  if (permissions.includes("residency.verify")) {
    sources.push({ keys: ["my_assigned"], load: () => loadMyAssignmentMetrics(sessionId) });
  }
  if (!sources.length) return <p className="mt-5 text-sm text-muted">No queue metrics are available for your permissions.</p>;

  const results = await Promise.allSettled(sources.map(source => source.load()));
  const metrics = sources.flatMap(({ keys }, index) => {
    const result = results[index];
    return keys.map(key => ({ key, value: result.status === "fulfilled" ? result.value.find(row => row.metric === key) : undefined }));
  });

  return <section aria-labelledby="queue-overview" className="mt-6">
    <h2 id="queue-overview" className="font-semibold">Queue overview</h2>
    {metrics.some(item => !item.value) && <p role="status" className="mt-2 text-sm text-muted">
      {metrics.every(item => !item.value) ? "Queue metrics are temporarily unavailable." : "Some queue metrics are temporarily unavailable."}
    </p>}
    <ul className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {metrics.map(({ key, value }) => {
        const [label, href] = definitions[key];
        const residency = key === "assigned" || key === "unassigned" || key === "my_assigned";
        return <li key={key} className="min-w-0 space-y-2 rounded-xl border border-line bg-paper p-4">
          <h3 className="font-semibold"><Link href={href} prefetch={false} className="text-pine hover:underline">{label}</Link></h3>
          {value ? <>
            <p className="display text-3xl tabular-nums">{counts.format(BigInt(value.total))}</p>
            <p className="text-sm text-muted">
              {value.oldest_at ? (residency ? "Oldest awaiting review: " : value.undated === "0" ? "Oldest: " : "Oldest dated case: ") +
                age(value.oldest_at, value.observed_at)
                : value.total === "0" ? "No cases in this queue." : residency ? "No cases awaiting review." : "Opening dates are unavailable."}
            </p>
            {value.oldest_at && value.undated !== "0" &&
              <p className="text-sm text-muted">Opening dates missing for {counts.format(BigInt(value.undated))}.</p>}
            <p className="text-xs text-muted">Observed <time dateTime={value.observed_at.toISOString()}>{timestamp.format(value.observed_at)} UTC</time></p>
          </> : <p className="text-sm text-muted">Unavailable</p>}
        </li>;
      })}
    </ul>
  </section>;
}
