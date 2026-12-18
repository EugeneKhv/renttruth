import Link from "next/link";
import { headers } from "next/headers";
import { readAccountSession } from "@/lib/server/auth-account";
import { getCatalogBuildingProfile } from "@/lib/server/building-catalog-profile";
import { residencyUploadsAllowed } from "@/lib/server/residency";
import { buildingIntentHref, readBuildingIntent } from "@/lib/building-intent";
import AccountPage from "../../account-page";
import VerificationPanel from "../verification-panel";

export const metadata = { title: "My verifications | RentInside" };

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function Verifications({ searchParams }: PageProps<"/account/verifications">) {
  const query = await searchParams;
  const intent = readBuildingIntent({ review: query.review, residency: query.bin });
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session) return <AccountPage title="My Verifications">
    <p className="my-4 text-muted">Sign in with a verified email address to start a private residency application.</p>
    <Link href={buildingIntentHref("/sign-in", intent)} className="font-semibold text-pine underline">Sign in</Link>
  </AccountPage>;
  const profile = intent ? await getCatalogBuildingProfile(intent.bin) : null;
  const building = profile?.kind === "building" ? profile : null;
  return <AccountPage title="My Verifications" accountSection="/account/verifications">
    {(query.bin !== undefined || query.review !== undefined) && !building &&
      <p className="mt-4 text-muted">The selected building is unavailable.</p>}
    {building && intent?.kind === "review" && <p className="mt-4 text-muted">
      Confirm residency at {building.primaryAddress ?? "building " + building.bin} to write your review. You can return to My Verifications from your account to check the decision.
    </p>}
    <VerificationPanel bin={building?.bin} address={building?.primaryAddress ?? undefined} uploadsEnabled={residencyUploadsAllowed()} />
  </AccountPage>;
}
