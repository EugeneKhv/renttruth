import type { Metadata } from "next";
import AccountForm from "../account-form";
import AccountPage from "../account-page";

export const metadata: Metadata = { title: "Sign In | RentTruth", referrer: "no-referrer" };

export default function SignInPage() {
  return (
    <AccountPage title="Sign in to RentTruth">
      <AccountForm mode="sign-in" />
    </AccountPage>
  );
}
