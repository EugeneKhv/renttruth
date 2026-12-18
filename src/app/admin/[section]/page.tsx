import { notFound } from "next/navigation";
import { Suspense } from "react";
import { residencyUploadsAllowed } from "@/lib/server/residency";
import { requireStaffSession } from "@/lib/server/staff-session";
import CaseworkQueue from "../../account/review-cases/casework-queue";
import ModerationQueue from "../../account/review-moderation/moderation-queue";
import VerificationPanel from "../../account/verification-panel";
import AdminShell, { adminHref, adminSections } from "../admin-shell";
import SecurityAudit from "../security-audit";
import StaffDirectory from "../staff-directory";
import ResidencyAssignments from "../residency-assignments";
import SystemHealth from "../system-health";

export async function generateMetadata({ params }: PageProps<"/admin/[section]">) {
  const { section } = await params;
  const title = adminSections.find(item => item.slug === section)?.title ?? "Administration";
  return { title: title + " | RentInside" };
}

export default async function AdminSection({ params, searchParams }: PageProps<"/admin/[section]">) {
  const { section } = await params;
  const current = adminSections.find(item => item.slug === section);
  if (!current) notFound();
  const session = await requireStaffSession("permission" in current ? current.permission : undefined);
  const query = await searchParams;
  const path = adminHref(current.slug);

  if (current.slug === "system-health") {
    return <AdminShell current={current} policy={session.policy}>
      <Suspense fallback={<p role="status" className="mt-5">Loading system observations…</p>}>
        <SystemHealth sessionId={session.session.id} />
      </Suspense>
    </AdminShell>;
  }

  if (current.slug === "staff" || current.slug === "residency-assignments") {
    return <AdminShell current={current} policy={session.policy}>
      {current.slug === "staff" ? <StaffDirectory sessionId={session.session.id} query={query} /> :
        <ResidencyAssignments sessionId={session.session.id}
          authorized={session.policy.assignmentReauthenticated} query={query} />}
    </AdminShell>;
  }

  return <AdminShell current={current} policy={session.policy}>
    {"queue" in current
      ? <CaseworkQueue sessionId={session.session.id} queue={current.queue} pageInput={query.page} queueHref={path + "?page="} />
      : current.slug === "review-moderation"
        ? <ModerationQueue sessionId={session.session.id} query={query} path={path} />
        : current.slug === "security-audit"
          ? <SecurityAudit canResume={session.policy.auditRemainingMs > 0} />
          : <VerificationPanel staff uploadsEnabled={residencyUploadsAllowed()} />}
  </AdminShell>;
}
