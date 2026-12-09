import Link from "next/link";
import { headers } from "next/headers";
import { readAccountSession } from "@/lib/server/auth-account";
import { getCatalogBuildingProfile } from "@/lib/server/building-catalog-profile";
import { residencyUploadsAllowed } from "@/lib/server/residency";
import { binId } from "@/lib/nyc-search";
import AccountPage from "../../account-page";
import VerificationPanel from "../verification-panel";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function Verifications({ searchParams }: PageProps<"/account/verifications">) {
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session) return <AccountPage title="My Verifications">
    <p className="my-4 text-muted">Sign in with a verified email address to start a private residency application.</p>
    <Link href="/sign-in" className="font-semibold text-pine underline">Sign in</Link>
  </AccountPage>;
  const query = (await searchParams).bin;
  const requested = typeof query === "string" ? binId(query) : null;
  const profile = requested ? await getCatalogBuildingProfile(requested) : null;
  const building = profile?.kind === "building" ? profile : null;
  return <AccountPage title="My Verifications">
    {requested && !building && <p className="mt-4 text-muted">The selected building is unavailable.</p>}
    <VerificationPanel bin={building?.bin} address={building?.primaryAddress ?? undefined} uploadsEnabled={residencyUploadsAllowed()} />
  </AccountPage>;
}
