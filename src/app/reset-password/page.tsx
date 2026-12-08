import type { Metadata } from "next";
import AccountForm from "../account-form";
import AccountPage from "../account-page";

export const metadata: Metadata = { title: "Reset Password | RentTruth", referrer: "no-referrer" };

export default function ResetPasswordPage() {
  return (
    <AccountPage title="Reset your password">
      <p className="mt-3 text-muted">Choose a new password. This will sign you out on all devices.</p>
      <AccountForm mode="reset-password" />
    </AccountPage>
  );
}
