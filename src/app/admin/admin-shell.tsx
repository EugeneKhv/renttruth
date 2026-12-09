import Link from "next/link";
import type { ReactNode } from "react";
import type { Permission, Role } from "@/lib/server/auth-access";
import AdminSignOut from "./admin-sign-out";

const dashboard = { slug: "", title: "Dashboard" };
export const adminSections = [
  { slug: "review-moderation", title: "Review moderation", permission: "moderation.queue" },
  { slug: "complaints", title: "Complaints", permission: "moderation.queue", queue: "reports" },
  { slug: "appeals", title: "Appeals", permission: "moderation.queue", queue: "appeals" },
  { slug: "management-replies", title: "Management replies", permission: "moderation.queue", queue: "responses" },
  { slug: "residency-verification", title: "Residency verification", permission: "residency.verify" },
  { slug: "representatives", title: "Representatives", permission: "accounts.manage", queue: "authority" },
  { slug: "security-audit", title: "Security audit", permission: "security.audit.read" },
  { slug: "staff", title: "Staff & permissions", permission: "staff.directory.read" },
  { slug: "residency-assignments", title: "Residency assignments", permission: "residency.assign" },
  { slug: "system-health", title: "System health", permission: "system.health.read" },
] as const;

export function availableSections(permissions: Permission[]) {
  return adminSections.filter(section => !("permission" in section) || permissions.includes(section.permission));
}

export function adminHref(slug: string) {
  return slug ? "/admin/" + slug : "/admin";
}

export default function AdminShell({ current, policy, children }: {
  current: { slug: string; title: string };
  policy: { role: Role; permissions: Permission[] };
  children: ReactNode;
}) {
  return <div className="frame py-6 sm:py-10">
    <header className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-b border-line pb-4">
      <Link href="/admin" prefetch={false} className="inline-flex min-h-11 items-center font-bold tracking-tight text-pine">
        RentTruth Administration
      </Link>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="rounded-full border border-line bg-white px-3 py-1 text-sm font-semibold text-pine">
          {policy.role === "admin" ? "Administrator" : "Moderator"}
        </span>
        <Link href="/account" prefetch={false} className="inline-flex min-h-11 items-center text-sm font-semibold text-pine hover:underline">My Account</Link>
        <AdminSignOut />
      </div>
    </header>
    <div className="mt-5 grid gap-5 lg:grid-cols-[14rem_minmax(0,1fr)]">
      <aside className="self-start rounded-2xl border border-line bg-white p-2">
        <nav aria-label="Administration" className="flex flex-wrap gap-1 lg:flex-col">
          {[dashboard, ...availableSections(policy.permissions)].map(section =>
            <Link key={section.slug} href={adminHref(section.slug)} prefetch={false}
              aria-current={current.slug === section.slug ? "page" : undefined}
              className="inline-flex min-h-11 items-center rounded-xl px-3 py-2 text-sm font-semibold text-pine hover:bg-paper aria-[current=page]:bg-pine aria-[current=page]:text-white">
              {section.title}
            </Link>)}
        </nav>
      </aside>
      <main className="min-w-0 rounded-2xl border border-line bg-white p-4 sm:p-7">
        <h1 className="display text-3xl tracking-tight sm:text-4xl">{current.title}</h1>
        {children}
      </main>
    </div>
  </div>;
}
