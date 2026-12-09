import { reviewIndicators } from "@/lib/reviews";
import { loadBuildingFeedback, type PublicBuildingFeedback } from "@/lib/server/building-ratings";
import { caseInput, complaintCategories } from "@/lib/review-casework";
import CaseworkForm from "../../casework-form";

const monthFormat = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

function ReportFeedback({ token, response = false }: { token: string; response?: boolean }) {
  return <details className="mt-3 text-sm">
    <summary className="cursor-pointer font-semibold text-pine">{response ? "Report response" : "Report review"}</summary>
    <div className="mt-2 space-y-2">
      <p><a href="/sign-in" className="underline">Sign in</a> with a verified email to submit a private report.</p>
      <CaseworkForm operation="report-feedback" target={token} kind={response ? "response" : "review"} button="Submit report" refresh={false}>
        <label className="block">Reason
          <select name="reason" className={caseInput} required defaultValue="">
            <option value="" disabled>Choose a reason</option>
            {complaintCategories.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </CaseworkForm>
    </div>
  </details>;
}

function RatingValue({ rating }: { rating: PublicBuildingFeedback["overall"] }) {
  if (!rating) return <p className="text-sm text-muted">Not enough reviews</p>;
  const { score, responseRange } = rating;
  const color = score < 2.5 ? "bg-rose-700" : score < 3.5 ? "bg-amber-700" : "bg-pine";
  return (
    <>
      <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
        <span className="font-bold tabular-nums">{score.toFixed(1)} / 5</span>
        <span className="text-sm text-muted">{responseRange.replace("-", "–")} responses</span>
      </p>
      <div aria-hidden="true" className="mt-2 h-1.5 overflow-hidden rounded-full bg-line">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${score * 20}%` }} />
      </div>
    </>
  );
}

export async function ResidentFeedback({ bin, page }: { bin: string; page: number }) {
  const feedback = await loadBuildingFeedback(bin, page);
  if (!feedback) return (
    <p role="status" className="mt-8 rounded-2xl border border-line p-5 text-muted">
      Resident reviews and ratings are temporarily unavailable. Please try again later.
    </p>
  );
  const href = (nextPage: number) => `/buildings/${bin}${nextPage === 1 ? "" : `?reviewPage=${nextPage}`}#resident-reviews`;
  return (
    <>
      <section aria-labelledby="building-rating" className="mt-8 rounded-2xl border border-line bg-white p-5 sm:p-7">
        <h2 id="building-rating" className="display text-2xl">Building rating</h2>
        <div className="mt-2 max-w-sm"><RatingValue rating={feedback.overall} /></div>
        <dl className="mt-6 grid gap-x-7 gap-y-4 sm:grid-cols-2">
          {reviewIndicators.map(({ id, label }) => (
            <div key={id} className="border-t border-line pt-3">
              <dt className="font-semibold">{label}</dt>
              <dd><RatingValue rating={feedback.categories[id - 1]} /></dd>
            </div>
          ))}
        </dl>
      </section>
      <section aria-labelledby="resident-reviews" className="mt-8">
        <h2 id="resident-reviews" className="display scroll-mt-4 text-2xl">Resident reviews</h2>
        {feedback.reviews.length === 0 ? (
          <p className="mt-3 text-muted">{page === 1 ? "No resident reviews yet." : "No reviews on this page."}</p>
        ) : (
          <ol className="mt-4 space-y-3">
            {feedback.reviews.map(({ text, publicationMonth, reportToken, response }) => (
              <li key={reportToken}>
                <article className="rounded-2xl border border-line bg-white p-5">
                  <header className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="text-sm font-semibold text-pine">Verified Resident</p>
                    {publicationMonth && (
                      <time dateTime={publicationMonth} className="text-sm text-muted">
                        {monthFormat.format(new Date(publicationMonth + "-01T00:00:00Z"))}
                      </time>
                    )}
                  </header>
                  <p className="mt-3 whitespace-pre-wrap wrap-anywhere">{text}</p>
                  <ReportFeedback token={reportToken} />
                  <a href={`/account/management?bin=${bin}&review=${reportToken}`} className="mt-2 inline-block text-sm text-pine underline">
                    Submit a management response
                  </a>
                  {response && <section className="mt-4 border-t border-line pt-4">
                    <h3 className="text-sm font-semibold text-pine">Verified Management Representative</h3>
                    <p className="mt-2 whitespace-pre-wrap wrap-anywhere">{response.text}</p>
                    <ReportFeedback token={response.reportToken} response />
                  </section>}
                </article>
              </li>
            ))}
          </ol>
        )}
        {(page > 1 || feedback.hasNext) && (
          <nav aria-label="Resident review pages" className="mt-4 flex flex-wrap gap-4 text-sm font-semibold text-pine">
            {page > 1 && <a href={href(page - 1)} className="inline-flex min-h-11 items-center underline">Previous reviews</a>}
            {feedback.hasNext && <a href={href(page + 1)} className="inline-flex min-h-11 items-center underline">Next reviews</a>}
          </nav>
        )}
      </section>
    </>
  );
}
