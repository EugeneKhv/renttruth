import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { readAccountSession } from "@/lib/server/auth-account";
import AccountPage from "../account-page";
import AccountPanel from "./account-panel";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata: Metadata = { title: "My Account | RentInside", referrer: "no-referrer" };

export default async function PrivateAccountPage() {
  const requestHeaders = await headers();
  const session = await readAccountSession(requestHeaders).catch(() => null);
  if (!session) redirect("/sign-in");

  return (
    <AccountPage title="My account" accountSection="/account">
      {session.policy.role !== "user" && <nav aria-label="Staff tools" className="mt-4 flex flex-wrap gap-4 text-sm font-semibold text-pine">
        <Link href="/admin" prefetch={false} className="underline">Administration</Link>
        {session.policy.permissions.includes("moderation.queue") && <Link href="/account/review-cases" prefetch={false} className="underline">Review cases</Link>}
        {session.policy.permissions.includes("accounts.manage") && <Link href="/account/review-cases?queue=authority" prefetch={false} className="underline">Management authority queue</Link>}
        {session.policy.permissions.includes("moderation.queue") && <Link href="/account/review-moderation" prefetch={false} className="underline">Review moderation</Link>}
        {session.policy.permissions.includes("residency.verify") && <Link href="/account/verification-review" prefetch={false} className="underline">Assigned verifications</Link>}
      </nav>}
      <AccountPanel />
    </AccountPage>
  );
}
