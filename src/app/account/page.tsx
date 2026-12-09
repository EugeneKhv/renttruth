import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { readAccountSession } from "@/lib/server/auth-account";
import AccountPage from "../account-page";
import AccountPanel from "./account-panel";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata: Metadata = { title: "My Account | RentTruth", referrer: "no-referrer" };

export default async function PrivateAccountPage() {
  const requestHeaders = await headers();
  const session = await readAccountSession(requestHeaders).catch(() => null);
  if (!session) redirect("/sign-in");

  return (
    <AccountPage title="My account">
      <nav aria-label="Account services" className="mt-4 flex flex-wrap gap-4 text-sm font-semibold text-pine">
        <Link href="/account/verifications" prefetch={false} className="underline">My Verifications</Link>
        <Link href="/account/reviews" prefetch={false} className="underline">My Reviews</Link>
        <Link href="/account/management" prefetch={false} className="underline">Management representation</Link>
        {session.policy.role !== "user" && <Link href="/admin" prefetch={false} className="underline">Administration</Link>}
        {session.policy.permissions.includes("moderation.queue") && <Link href="/account/review-cases" prefetch={false} className="underline">Review cases</Link>}
        {session.policy.permissions.includes("accounts.manage") && <Link href="/account/review-cases?queue=authority" prefetch={false} className="underline">Management authority queue</Link>}
        {session.policy.permissions.includes("moderation.queue") && <Link href="/account/review-moderation" prefetch={false} className="underline">Review moderation</Link>}
        {session.policy.permissions.includes("residency.verify") && <Link href="/account/verification-review" prefetch={false} className="underline">Assigned verifications</Link>}
      </nav>
      <AccountPanel />
    </AccountPage>
  );
}
