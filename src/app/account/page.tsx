import type { Metadata } from "next";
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
      <AccountPanel />
    </AccountPage>
  );
}
