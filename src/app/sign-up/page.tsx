import type { Metadata } from "next";
import Link from "next/link";
import RegistrationForm from "./registration-form";

export const metadata: Metadata = {
  title: "Create an account | RentTruth",
  referrer: "no-referrer",
};

export default function SignUpPage() {
  return (
    <main className="frame py-8 sm:py-14">
      <Link href="/" className="inline-flex min-h-11 items-center font-bold tracking-tight text-pine">
        RentTruth
      </Link>
      <section aria-labelledby="registration-title" className="mx-auto mt-5 max-w-lg rounded-[24px] border border-line bg-white p-5 sm:p-9">
        <h1 id="registration-title" className="display text-4xl tracking-[-0.045em]">Create your account</h1>
        <p className="mt-3 text-muted">Verify your email to set up your RentTruth account. Your email stays private.</p>
        <RegistrationForm />
      </section>
    </main>
  );
}
