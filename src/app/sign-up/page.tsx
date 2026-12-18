import type { Metadata } from "next";
import Link from "next/link";
import AccountPage from "../account-page";
import { buildingIntentHref, readBuildingIntent } from "@/lib/building-intent";
import RegistrationForm from "./registration-form";

export const metadata: Metadata = {
  title: "Create an account | RentInside",
  referrer: "no-referrer",
};

export default async function SignUpPage({ searchParams }: PageProps<"/sign-up">) {
  const intent = readBuildingIntent(await searchParams);
  return (
    <AccountPage title="Create your account">
        <p className="mt-3 text-muted">Verify your email to set up your RentInside account. Your email stays private.</p>
        <RegistrationForm intent={intent} />
        {intent && <p className="mt-3 text-sm text-muted">
          Already have an account? <Link href={buildingIntentHref("/sign-in", intent)}
            className="font-semibold text-pine underline">Sign in to continue</Link>.
        </p>}
      </AccountPage>
  );
}
