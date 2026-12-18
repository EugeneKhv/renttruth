import type { Metadata } from "next";
import { readBuildingIntent } from "@/lib/building-intent";
import AccountForm from "../account-form";
import AccountPage from "../account-page";

export const metadata: Metadata = { title: "Reset Password | RentInside", referrer: "no-referrer" };

export default async function ResetPasswordPage({ searchParams }: PageProps<"/reset-password">) {
  const intent = readBuildingIntent(await searchParams);
  return (
    <AccountPage title="Reset your password">
      <p className="mt-3 text-muted">Choose a new password. This will sign you out on all devices.</p>
      <AccountForm mode="reset-password" intent={intent} />
    </AccountPage>
  );
}
