import Link from "next/link";
import { notFound } from "next/navigation";
import { getCatalogBuildingProfile } from "@/lib/server/building-catalog-profile";
import { binId } from "@/lib/nyc-search";
import { cache, Suspense } from "react";
import { ResidentFeedback } from "./resident-feedback";
import { amenityBlocks, buildingInfoBlocks, environmentBlocks } from "@/lib/amenity-blocks";
import { CityRecords, recordBlocks } from "./city-records";
import { HousingConditions } from "./housing-conditions";
import { isBlockEnabled } from "@/lib/server/city-data/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const loadProfile = cache(getCatalogBuildingProfile);

export async function generateMetadata({ params }: PageProps<"/buildings/[bin]">) {
  const { bin } = await params;
  const profile = await loadProfile(bin);
  return { title: profile?.kind === "building" && profile.primaryAddress
    ? profile.primaryAddress + " | RentInside" : "Building profile | RentInside" };
}

export default async function BuildingPage({ params, searchParams }: PageProps<"/buildings/[bin]">) {
  const [{ bin }, query] = await Promise.all([params, searchParams]);
  if (!binId(bin)) notFound();
  const page = typeof query.reviewPage === "string" && /^[1-9]\d{0,4}$/.test(query.reviewPage)
    ? Math.min(10000, Number(query.reviewPage)) : 1;

  const building = await loadProfile(bin);
  if (building === null || building.kind === "invalid") notFound();
  const otherAddresses = building.kind === "building"
    ? building.addresses.filter(address => address !== building.primaryAddress) : [];
  const housing = isBlockEnabled("hpd-violations") || isBlockEnabled("hpd-complaints");
  const cityRecords = recordBlocks.some(block => isBlockEnabled(block));
  const amenities = amenityBlocks.some(block => isBlockEnabled(block));
  const buildingInfo = buildingInfoBlocks.some(block => isBlockEnabled(block));
  const environment = environmentBlocks.some(block => isBlockEnabled(block));

  return (
    <main id="main-content" tabIndex={-1} className="frame max-w-3xl py-9 sm:py-14">
      <Link href="/#building-address" className="text-sm font-semibold text-pine underline underline-offset-4">Back to RentInside search</Link>
      {building.kind === "unavailable" ? (
        <section aria-labelledby="catalog-unavailable" className="mt-7 ui-card p-6">
          <h1 id="catalog-unavailable" className="display text-3xl">Building details unavailable</h1>
          <p className="mt-3 text-muted">
            The building catalog is temporarily unavailable. Please try again later.
          </p>
        </section>
      ) : (
        <>
          <h1 className="display mt-7 text-4xl tracking-tight sm:text-5xl">
            {building.primaryAddress ?? `Building BIN ${building.bin}`}
          </h1>
          {otherAddresses.length > 0 && (
            <p className="mt-3 text-sm text-muted">
              {building.primaryAddress ? "Other recorded addresses: " : "Recorded addresses: "}
              {otherAddresses.join("; ")}
            </p>
          )}
          <div className="mt-5 flex flex-wrap gap-3">
            <Link href={"/account/reviews/" + building.bin} prefetch={false}
              className="ui-primary">Write a review</Link>
            <Link href={"/account/verifications?bin=" + building.bin} prefetch={false}
              className="ui-secondary">Verify residency</Link>
          </div>
          <nav aria-label="On this building page" className="mt-3 flex flex-wrap gap-x-5 text-sm font-semibold text-pine">
            <a href="#resident-reviews" className="inline-flex min-h-11 items-center underline">Read resident reviews</a>
            {housing && <a href="#housing-conditions" className="inline-flex min-h-11 items-center underline">Housing conditions</a>}
            {cityRecords && <a href="#city-records" className="inline-flex min-h-11 items-center underline">Safety and pests</a>}
            {buildingInfo && <a href="#building-information" className="inline-flex min-h-11 items-center underline">Building Information</a>}
            {environment && <a href="#environmental-factors" className="inline-flex min-h-11 items-center underline">Environmental factors</a>}
            {amenities && <a href="#neighborhood-amenities" className="inline-flex min-h-11 items-center underline">Neighborhood &amp; Amenities</a>}
            <a href="#building-record" className="inline-flex min-h-11 items-center underline">Official building details</a>
          </nav>
          <Suspense fallback={<p id="resident-reviews" role="status" className="mt-6 text-muted">Loading resident reviews and ratings…</p>}>
            <ResidentFeedback bin={building.bin} page={page} />
          </Suspense>
          {housing && (
            <Suspense fallback={<p id="housing-conditions" role="status" className="mt-8 text-muted">Loading housing conditions…</p>}>
              <HousingConditions bin={building.bin} />
            </Suspense>
          )}
          {(cityRecords || amenities || buildingInfo || environment) && (
            <Suspense fallback={<p id="city-records" role="status" className="mt-8 text-muted">Loading city records…</p>}>
              <CityRecords bin={building.bin} coordinates={building.kind === "building" ? building.coordinates : null} />
            </Suspense>
          )}
          <section aria-labelledby="building-record" className="mt-8 ui-card p-5 sm:p-7">
            <h2 id="building-record" className="display scroll-mt-4 text-2xl">Official building details</h2>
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
