import Link from "next/link";
import type { ReactNode } from "react";

export default function AccountPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="frame py-8 sm:py-14">
      <Link href="/" className="inline-flex min-h-11 items-center font-bold tracking-tight text-pine">RentTruth</Link>
      <section aria-labelledby="account-title" className="mx-auto mt-5 max-w-lg rounded-[24px] border border-line bg-white p-5 sm:p-9">
        <h1 id="account-title" className="display text-4xl tracking-[-0.045em]">{title}</h1>
        {children}
      </section>
    </main>
  );
}
