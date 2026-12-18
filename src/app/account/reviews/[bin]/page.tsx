import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { binId } from "@/lib/nyc-search";
import { buildingIntentHref } from "@/lib/building-intent";
import { getCatalogBuildingProfile } from "@/lib/server/building-catalog-profile";
import { readAccountSession } from "@/lib/server/auth-account";
import { loadReviewEditor } from "@/lib/server/review-editor";
import AccountPage from "../../../account-page";
import ReviewForm from "./review-form";

export const metadata = { title: "Write a review | RentInside" };

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function ReviewPage({ params }: PageProps<"/account/reviews/[bin]">) {
  const { bin } = await params;
  if (!binId(bin)) notFound();
  const building = await getCatalogBuildingProfile(bin);
  if (!building || building.kind === "invalid") notFound();
  if (building.kind === "unavailable") {
    return <AccountPage title="Write a review"><p className="mt-5">Building details are temporarily unavailable.</p></AccountPage>;
  }
  const session = await readAccountSession(await headers()).catch(() => null);
  const editor = session ? await loadReviewEditor(session.session.id, bin).catch(() => undefined) : null;
  const intent = { kind: "review", bin } as const;
  return <AccountPage title="Write a review">
    <Link href={"/buildings/" + bin} className="mt-3 inline-block text-sm font-semibold text-pine underline">
      {building.primaryAddress ?? "Building BIN " + bin}
    </Link>
    {!session ? <div className="mt-5 space-y-3 text-sm">
      <p>Sign in with a verified email to write or resume your review.</p>
      <Link href={buildingIntentHref("/sign-in", intent)} className="mr-4 font-semibold text-pine underline">Sign in</Link>
      <Link href={buildingIntentHref("/sign-up", intent)} className="font-semibold text-pine underline">Create an account</Link>
    </div> : editor === undefined ? <p className="mt-5">The review editor is temporarily unavailable. Try again later.</p>
      : !editor ? <div className="mt-5 space-y-3 text-sm">
        <p>Verified residency at this building is required. Former residents can submit reviews within 24 months of moving out.</p>
        <Link href={"/account/verifications?review=" + bin} className="font-semibold text-pine underline">Verify residency</Link>
      </div> : <ReviewForm bin={bin} initial={editor} />}
  </AccountPage>;
}
