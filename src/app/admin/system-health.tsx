import { loadSystemHealth } from "@/lib/server/staff-console";
import { residencyUploadsAllowed } from "@/lib/server/evidence-gate";
import type { HealthState } from "@/lib/server/monitoring-types";

const components = [
  ["postgres", "PostgreSQL", "Connection serving the monitoring snapshot."],
  ["catalog", "Building catalog", "Read check against the published catalog."],
  ["mail", "Mail transport", "The application has no production mail transport configured."],
  ["document_pipeline", "Document processing", "Local scanner and sanitizer smoke check."],
  ["evidence_cleanup", "Evidence cleanup", "File and metadata cleanup, including deletion retries."],
  ["session_cleanup", "Expired session cleanup", "Removal of sessions outside the retention window."],
  ["journal_cleanup", "Staff journal cleanup", "Pruning of expired residency audit entries."],
  ["backup", "Database backup", "Most recent backup completion reported by the backup operator."],
  ["wal", "WAL archiving", "PostgreSQL archiver configuration, activity and archive usability."],
] as const;
const labels: Record<HealthState, string> = {
  healthy: "Healthy", warning: "Warning", unavailable: "Unavailable",
  not_configured: "Not configured", not_verified: "Not verified", stale: "Stale",
};
const colors: Record<HealthState, string> = {
  healthy: "bg-mint text-pine", warning: "bg-amber-100 text-amber-950", unavailable: "bg-red-100 text-red-900",
  not_configured: "bg-paper text-muted", not_verified: "bg-paper text-muted", stale: "bg-amber-100 text-amber-950",
};
const time = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function ObservedTime({ date }: { date: Date | null | undefined }) {
  return date ? <time dateTime={date.toISOString()}>{time.format(date)} UTC</time> : <>Not recorded</>;
}

export default async function SystemHealth({ sessionId }: { sessionId: string }) {
  const observations = await loadSystemHealth(sessionId).catch(() => null);
  const pipelineEnabled = residencyUploadsAllowed();
  return <div className="mt-5 space-y-4">
    <p className="text-sm text-muted">Background observations reflect the last recorded check or job run.</p>
    {observations === null && <p role="status" className="text-sm">The monitoring snapshot is temporarily unavailable.</p>}
    <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {components.map(([key, label, description]) => {
        const observation = observations?.find(row => row.component === key);
        const state = key === "mail" ? "not_configured" : key === "document_pipeline" && !pipelineEnabled
          ? "not_verified" : observation?.state ?? "unavailable";
        return <li key={key} className="space-y-3 rounded-xl border border-line p-4 text-sm">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h2 className="font-semibold">{label}</h2>
            <span className={"rounded-lg px-2 py-1 text-xs font-semibold " + colors[state]}>{labels[state]}</span>
          </div>
          <p className="text-muted">{key === "document_pipeline" && !pipelineEnabled
            ? "Document operations require acceptance of the Linux pipeline." : description}</p>
          <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] gap-x-3 gap-y-2">
            <dt className="text-muted">Last observation</dt><dd><ObservedTime date={observation?.observed_at} /></dd>
            <dt className="text-muted">{key === "wal" ? "Last archiver success" : "Last success"}</dt><dd><ObservedTime date={observation?.last_success_at} /></dd>
            {key === "journal_cleanup" && <>
              <dt className="text-muted">Expired entries awaiting deletion</dt><dd>{observation?.pending ?? "Not observed"}</dd>
            </>}
            {key === "wal" && <>
              <dt className="text-muted">Current configuration</dt>
              <dd>{observation?.wal_configured == null ? "Unavailable" : observation.wal_configured ? "Configured" : "Not configured"}</dd>
              <dt className="text-muted">Archive usability</dt><dd>Not verified</dd>
            </>}
            {key === "evidence_cleanup" && <>
              <dt className="text-muted">Deferred deletions</dt><dd>{observation?.delayed ?? "Not observed"}</dd>
              <dt className="text-muted">Failed deletions</dt><dd>{observation?.failed ?? "Not observed"}</dd>
            </>}
          </dl>
        </li>;
      })}
    </ul>
  </div>;
}
