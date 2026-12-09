import Link from "next/link";
import { notFound } from "next/navigation";
import { getCatalogBuildingProfile } from "@/lib/server/building-catalog-profile";
import { binId } from "@/lib/nyc-search";
import { Suspense } from "react";
import { ResidentFeedback } from "./resident-feedback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export default async function BuildingPage({ params, searchParams }: PageProps<"/buildings/[bin]">) {
  const [{ bin }, query] = await Promise.all([params, searchParams]);
  if (!binId(bin)) notFound();
  const page = typeof query.reviewPage === "string" && /^[1-9]\d{0,4}$/.test(query.reviewPage)
    ? Math.min(10000, Number(query.reviewPage)) : 1;

  const building = await getCatalogBuildingProfile(bin);
  if (building === null || building.kind === "invalid") notFound();

  return (
    <main className="frame max-w-3xl py-9 sm:py-14">
      <Link href="/" className="text-sm font-semibold text-pine underline underline-offset-4">Back to RentTruth search</Link>
      {building.kind === "unavailable" ? (
        <div className="mt-7 rounded-2xl border border-line p-6">
          <h1 className="display text-3xl">Building details unavailable</h1>
          <p className="mt-3 text-muted">
            The building catalog is temporarily unavailable. Please try again later.
          </p>
        </div>
      ) : (
        <>
          <h1 className="display mt-7 text-4xl tracking-tight sm:text-5xl">
            {building.primaryAddress ?? `Building BIN ${building.bin}`}
          </h1>
          {building.addresses.length > 0 && (
            <p className="mt-3 text-sm text-muted">
              {building.primaryAddress ? "Other recorded addresses: " : "Recorded addresses: "}
              {building.addresses.filter((address) => address !== building.primaryAddress).join("; ") ||
                (building.primaryAddress ? "" : building.addresses[0])}
            </p>
          )}
          <div className="mt-4 flex flex-wrap gap-3">
            <Link href={"/account/reviews/" + building.bin} prefetch={false}
              className="inline-flex min-h-11 items-center rounded-xl bg-pine px-4 font-semibold text-white">Write a review</Link>
            <Link href={"/account/verifications?bin=" + building.bin} prefetch={false}
              className="inline-flex min-h-11 items-center rounded-xl border border-line px-4 font-semibold text-pine">Verify residency</Link>
          </div>
          <section aria-labelledby="building-record" className="mt-8 rounded-2xl border border-line bg-white p-5 sm:p-7">
            <h2 id="building-record" className="display text-2xl">Official building details</h2>
            <dl className="mt-4 grid gap-x-6 gap-y-4 sm:grid-cols-2">
              {[
                ["Building Identification Number (BIN)", building.bin],
                ["Base tax lot (BBL)", building.baseBbl ?? "Unknown"],
                ["MapPLUTO tax lot (BBL)", building.mapPlutoBbl ?? "Unknown"],
                ["Borough", building.borough ?? "Unknown"],
                ["ZIP code", building.zip ?? "Unknown"],
                ["Coordinates", building.coordinates
                  ? `${building.coordinates.latitude}, ${building.coordinates.longitude}`
                  : "Unknown"],
                ["Construction year", building.year ?? "Unknown"],
                ["Roof height", building.roofHeight ? `${building.roofHeight} ft` : "Unknown"],
                ["Residential registration", building.registered ? "HPD record available" : "Unknown"],
              ].map(([label, value]) => (
                <div key={label} className="border-t border-line pt-3">
                  <dt className="text-sm text-muted">{label}</dt>
                  <dd className="mt-1 font-semibold">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
          <Suspense fallback={<p role="status" className="mt-8 text-muted">Loading resident reviews and ratings…</p>}>
            <ResidentFeedback bin={building.bin} page={page} />
          </Suspense>
          <section aria-labelledby="sources" className="mt-7">
            <h2 id="sources" className="display text-2xl">Data sources</h2>
            {building.sources.length ? (
              <ul className="mt-3 space-y-2 text-sm text-muted">
                {building.sources.map(({ label, url, updatedAt }) => (
                  <li key={url}>
                    <a href={url} className="font-semibold text-pine underline underline-offset-4">{label}</a>
                    {" · "}
                    {updatedAt
                      ? <>Source updated <time dateTime={updatedAt}>{updatedAt.slice(0, 16).replace("T", " ")} UTC</time></>
                      : "Source update date unavailable"}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-sm text-muted">Unknown</p>
            )}
          </section>
        </>
      )}
    </main>
  );
}
