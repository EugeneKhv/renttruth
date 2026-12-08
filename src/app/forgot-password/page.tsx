import type { Metadata } from "next";
import AccountForm from "../account-form";
import AccountPage from "../account-page";

export const metadata: Metadata = { title: "Forgot Password | RentTruth", referrer: "no-referrer" };

export default function ForgotPasswordPage() {
  return (
    <AccountPage title="Forgot your password?">
      <p className="mt-3 text-muted">Enter your email address to request a password reset link.</p>
      <AccountForm mode="forgot-password" />
    </AccountPage>
  );
}
