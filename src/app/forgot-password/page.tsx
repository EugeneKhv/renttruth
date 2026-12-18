import type { Metadata } from "next";
import { readBuildingIntent } from "@/lib/building-intent";
import AccountForm from "../account-form";
import AccountPage from "../account-page";

export const metadata: Metadata = { title: "Forgot Password | RentInside", referrer: "no-referrer" };

export default async function ForgotPasswordPage({ searchParams }: PageProps<"/forgot-password">) {
  const intent = readBuildingIntent(await searchParams);
  return (
    <AccountPage title="Forgot your password?">
      <p className="mt-3 text-muted">Enter your email address to request a password reset link.</p>
      <AccountForm mode="forgot-password" intent={intent} />
    </AccountPage>
  );
}
