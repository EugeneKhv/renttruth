import type { Metadata } from "next";
import AccountForm from "../account-form";
import AccountPage from "../account-page";
import { readBuildingIntent } from "@/lib/building-intent";

export const metadata: Metadata = { title: "Sign In | RentInside", referrer: "no-referrer" };

export default async function SignInPage({ searchParams }: PageProps<"/sign-in">) {
  const intent = readBuildingIntent(await searchParams);
  return (
    <AccountPage title="Sign in to RentInside">
      <AccountForm mode="sign-in" intent={intent} />
    </AccountPage>
  );
}
