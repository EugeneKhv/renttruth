import type { Metadata } from "next";
import AccountForm from "../account-form";
import AccountPage from "../account-page";
import { binId } from "@/lib/nyc-search";

export const metadata: Metadata = { title: "Sign In | RentTruth", referrer: "no-referrer" };

export default async function SignInPage({ searchParams }: PageProps<"/sign-in">) {
  const requested = (await searchParams).review;
  const reviewBin = typeof requested === "string" ? binId(requested) ?? undefined : undefined;
  return (
    <AccountPage title="Sign in to RentTruth">
      <AccountForm mode="sign-in" reviewBin={reviewBin} />
    </AccountPage>
  );
}
