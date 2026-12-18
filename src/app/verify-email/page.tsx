import type { Metadata } from "next";
import AccountPage from "../account-page";
import { readBuildingIntent } from "@/lib/building-intent";
import VerificationForm from "./verification-form";

export const metadata: Metadata = {
  title: "Verify your email | RentInside",
  referrer: "no-referrer",
};

export default async function VerifyEmailPage({ searchParams }: PageProps<"/verify-email">) {
  const intent = readBuildingIntent(await searchParams);
  return (
    <AccountPage title="Verify your email">
        <p className="mt-3 text-muted">Confirm this address to finish setting up your RentInside account.</p>
        <VerificationForm intent={intent} />
      </AccountPage>
  );
}
