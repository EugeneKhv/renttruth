import Link from "next/link";
import type { ReactNode } from "react";

const accountSections = [
  ["/account", "Overview"],
  ["/account/verifications", "My Verifications"],
  ["/account/reviews", "My Reviews"],
  ["/account/management", "Management representation"],
] as const;

export default function AccountPage({ title, children, accountSection }: {
  title: string; children: ReactNode; accountSection?: typeof accountSections[number][0];
}) {
  return (
    <main id="main-content" tabIndex={-1} className="frame py-8 sm:py-14">
      <section aria-labelledby="account-title" className="ui-card mx-auto max-w-lg p-5 sm:p-9">
        <h1 id="account-title" className="display break-words text-3xl tracking-tight sm:text-4xl">{title}</h1>
        {accountSection && <nav aria-label="Account services" className="mt-4 flex flex-wrap gap-x-4 text-sm font-semibold text-pine">
          {accountSections.map(([href, label]) => <Link key={href} href={href} prefetch={false}
            aria-current={href === accountSection ? "page" : undefined}
            className="inline-flex min-h-11 items-center underline aria-[current=page]:no-underline">{label}</Link>)}
        </nav>}
        {children}
      </section>
    </main>
  );
}
