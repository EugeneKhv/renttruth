import type { Metadata } from "next";
import Link from "next/link";
import VerificationForm from "./verification-form";

export const metadata: Metadata = {
  title: "Verify your email | RentTruth",
  referrer: "no-referrer",
};

export default function VerifyEmailPage() {
  return (
    <main className="frame py-8 sm:py-14">
      <Link href="/" className="inline-flex min-h-11 items-center font-bold tracking-tight text-pine">
        RentTruth
      </Link>
      <section aria-labelledby="verify-title" className="mx-auto mt-5 max-w-lg rounded-[24px] border border-line bg-white p-5 sm:p-9">
        <h1 id="verify-title" className="display text-4xl tracking-[-0.045em]">Verify your email</h1>
        <p className="mt-3 text-muted">Confirm this address to finish setting up your RentTruth account.</p>
        <VerificationForm />
      </section>
    </main>
  );
}
