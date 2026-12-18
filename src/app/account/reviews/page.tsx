import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { readAccountSession } from "@/lib/server/auth-account";
import { listMyCasework, listMyReviews, listReviewDrafts } from "@/lib/server/review-editor";
import { caseInput, caseReasons } from "@/lib/review-casework";
import CaseworkForm from "../../casework-form";
import { moderationReasons, moderationStatuses } from "@/lib/review-moderation";
import AccountPage from "../../account-page";
import WithdrawReview from "./withdraw-review";

export const metadata = { title: "My reviews | RentInside" };

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function MyReviews() {
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session) redirect("/sign-in");
  const [drafts, reviews, casework] = await Promise.all([
    listReviewDrafts(session.session.id).catch(() => null),
    listMyReviews(session.session.id).catch(() => null),
    listMyCasework(session.session.id).catch(() => null),
  ]);
  return <AccountPage title="My Reviews" accountSection="/account/reviews">
    <h2 className="display mt-5 text-xl">Drafts</h2>
    {drafts === null ? <p className="mt-5">Drafts are temporarily unavailable.</p>
      : drafts.length ? <ul className="mt-5 space-y-3">
        {drafts.map(({ bin }) => <li key={bin}>
          <Link href={"/account/reviews/" + bin} prefetch={false} className="text-pine underline">Continue draft for building {bin}</Link>
        </li>)}
      </ul> : <p className="mt-5">You have no saved drafts.</p>}
    <h2 className="display mt-5 text-xl">Submitted reviews</h2>
    {reviews === null ? <p className="mt-3">Reviews are temporarily unavailable.</p> : reviews.length ? (
      <ul className="mt-3 space-y-3">
        {reviews.map(review => <li key={review.id} className="space-y-2 rounded-xl border border-line p-4 text-sm">
          <p className="font-semibold">Building {review.bin ?? "unavailable"} · Revision {review.revision_number}</p>
          <p>{moderationStatuses[review.status]}</p>
          {review.published && <p className="text-muted">This review has an active publication.</p>}
          {review.reason && <p>{moderationReasons[review.reason] ?? "A moderation decision was recorded for this revision."}</p>}
          {review.bin && <Link href={"/account/reviews/" + review.bin} prefetch={false} className="text-pine underline">Edit review</Link>}
          {review.can_withdraw && <WithdrawReview reviewId={review.id} revisionId={review.revision_id} />}
          {casework?.appealable.includes(review.id) && <details className="mt-2">
            <summary className="cursor-pointer font-semibold text-pine">Appeal decision</summary>
            <CaseworkForm operation="appeal" target={review.id} button="Submit appeal">
              <label className="mt-3 block">Why should the decision be reconsidered?
                <textarea name="text" required maxLength={1000} className={caseInput} rows={3} />
              </label>
            </CaseworkForm>
          </details>}
        </li>)}
      </ul>
    ) : <p className="mt-3">You have not submitted a review yet.</p>}
    <h2 className="display mt-5 text-xl">Appeals</h2>
    {casework === null ? <p className="mt-3">Appeals are temporarily unavailable.</p>
      : casework.appeals.length ? <ul className="mt-3 space-y-2">
        {casework.appeals.map((item, index) => <li key={index} className="rounded-xl border border-line p-4">
          <p className="font-semibold">Building {item.building} · {item.status === "pending" ? "Under review" : item.status === "upheld" ? "Decision upheld" : "Decision overturned"}</p>
          {item.reason && <p>{caseReasons[item.reason]}</p>}
        </li>)}
      </ul> : <p className="mt-3">No appeals submitted.</p>}
    <Link href="/" className="mt-5 inline-block text-pine underline">Find a building</Link>
  </AccountPage>;
}
