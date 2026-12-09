import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { readAccountSession } from "@/lib/server/auth-account";
import { residencyUploadsAllowed } from "@/lib/server/residency";
import AccountPage from "../../account-page";
import VerificationPanel from "../verification-panel";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function VerificationReview() {
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session || session.policy.role === "user" || session.policy.method !== "totp") notFound();
  return <AccountPage title="Assigned verifications">
    <VerificationPanel staff uploadsEnabled={residencyUploadsAllowed()} />
  </AccountPage>;
}
