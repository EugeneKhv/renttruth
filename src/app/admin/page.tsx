import Link from "next/link";
import { Suspense } from "react";
import { requireStaffSession } from "@/lib/server/staff-session";
import AdminShell, { adminHref, availableSections } from "./admin-shell";
import QueueOverview from "./queue-overview";

export const metadata = { title: "Administration dashboard | RentInside" };

export default async function AdminDashboard() {
  const { policy, session } = await requireStaffSession();
  return <AdminShell current={{ slug: "", title: "Dashboard" }} policy={policy}>
    <Suspense fallback={<p role="status" className="mt-5">Loading queue overview…</p>}>
      <QueueOverview sessionId={session.id} permissions={policy.permissions} />
    </Suspense>
    <h2 className="mt-6 font-semibold">Available workspaces</h2>
    <ul className="mt-3 grid gap-3 sm:grid-cols-2">
      {availableSections(policy.permissions).map(section => <li key={section.slug}>
        <Link href={adminHref(section.slug)} prefetch={false}
          className="flex min-h-14 items-center rounded-xl border border-line px-4 py-3 font-semibold text-pine hover:bg-paper">
          {section.title}
        </Link>
      </li>)}
    </ul>
  </AdminShell>;
}
