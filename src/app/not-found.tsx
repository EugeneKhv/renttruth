import Link from "next/link";

export const metadata = { title: "Page not found | RentInside" };

export default function NotFound() {
  return <main id="main-content" tabIndex={-1} className="frame max-w-3xl py-9 sm:py-14">
    <section aria-labelledby="missing-page" className="ui-card p-6 sm:p-9">
      <h1 id="missing-page" className="display text-4xl tracking-tight">Page not found</h1>
      <p className="mt-3 text-muted">This page may have moved or may no longer be available.</p>
      <div className="mt-5 flex flex-wrap gap-3">
        <Link href="/#building-address" className="ui-primary">
          Find a building
        </Link>
        <Link href="/" className="ui-secondary">
          Back to RentInside
        </Link>
      </div>
    </section>
  </main>;
}
