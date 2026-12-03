import Link from "next/link";
import { notFound } from "next/navigation";
import { getBuilding } from "@/lib/nyc-data";
import { binId, CityDataError } from "@/lib/nyc-search";

export default async function BuildingPage({ params }: PageProps<"/buildings/[bin]">) {
  const { bin } = await params;
  if (!binId(bin)) notFound();

  const building = await getBuilding(bin).catch((error: unknown) => {
    if (error instanceof CityDataError) return { kind: "unavailable" } as const;
    throw error;
  });

  if (!building) notFound();

  return (
    <main className="frame max-w-3xl py-9 sm:py-14">
      <Link href="/" className="text-sm font-semibold text-pine underline underline-offset-4">Back to RentTruth search</Link>
      {building.kind !== "building" ? (
        <div className="mt-7 rounded-2xl border border-line p-6">
          <h1 className="display text-3xl">Building details unavailable</h1>
          <p className="mt-3 text-muted">
            {building.kind === "unverified"
              ? "City records do not uniquely identify a building for this BIN."
              : "NYC Open Data is temporarily unavailable. Please try again later."}
          </p>
        </div>
      ) : (
        <>
          <h1 className="display mt-7 text-4xl tracking-tight sm:text-5xl">{building.addresses[0] ?? "Building address unknown"}</h1>
          {building.addresses.length > 1 && (
            <p className="mt-3 text-sm text-muted">Other recorded addresses: {building.addresses.slice(1).join("; ")}</p>
          )}
          <section aria-labelledby="building-record" className="mt-8 rounded-2xl border border-line bg-white p-5 sm:p-7">
            <h2 id="building-record" className="display text-2xl">Official building details</h2>
            <dl className="mt-4 grid gap-x-6 gap-y-4 sm:grid-cols-2">
              {[
                ["Building Identification Number (BIN)", bin],
                ["Base tax lot (BBL)", building.baseBbl ?? "Unknown"],
                ["MapPLUTO tax lot (BBL)", building.mapPlutoBbl ?? "Unknown"],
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
            <ul className="mt-3 space-y-2 text-sm text-muted">
              {building.sources.map(({ label, url, retrievedAt }) => (
                <li key={url}>
                  <a href={url} className="font-semibold text-pine underline underline-offset-4">{label}</a>
                  {" · Retrieved "}
                  <time dateTime={retrievedAt}>{retrievedAt.slice(0, 16).replace("T", " ")} UTC</time>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </main>
  );
}
