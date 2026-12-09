import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { binId } from "@/lib/nyc-search";
import { readAccountSession } from "@/lib/server/auth-account";
import { listMyCasework } from "@/lib/server/review-editor";
import { caseInput, caseReasons } from "@/lib/review-casework";
import { moderationReasons } from "@/lib/review-moderation";
import AccountPage from "../../account-page";
import CaseworkForm from "../../casework-form";

export const dynamic = "force-dynamic";

export default async function ManagementPage({ searchParams }: PageProps<"/account/management">) {
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session) redirect("/sign-in");
  const query = await searchParams;
  const bin = typeof query.bin === "string" ? binId(query.bin) : null;
  const token = typeof query.review === "string" && /^[a-f0-9-]{36}$/i.test(query.review) ? query.review : null;
  const data = await listMyCasework(session.session.id).catch(() => null);
  return <AccountPage title="Management representation">
    {!data ? <p className="mt-3">Management representation is temporarily unavailable.</p> : <>
      <p className="mt-4">Request authority for a specific building. RentTruth checks your role through an independently verified business contact.</p>
      <div className="mt-4 rounded-xl border border-line p-4">
        <CaseworkForm operation="management-authority" button="Request verification">
          <label className="block">Building BIN <input name="bin" className={caseInput} required pattern="[1-5][0-7][0-9]{5}" defaultValue={bin ?? ""} /></label>
          <label className="block">Public organization name <input name="text" className={caseInput} minLength={2} maxLength={120} required /></label>
        </CaseworkForm>
      </div>
      <h2 className="display mt-5 text-xl">Verification status</h2>
      {data.authorities.length ? <ul className="mt-2 space-y-2">
        {data.authorities.map(item => <li key={item.building}>{item.organization} · Building {item.building} · {item.status}</li>)}
      </ul> : <p className="mt-2">No requests submitted.</p>}
      {bin && token && <section className="mt-6 rounded-xl border border-line p-4">
        <h2 className="display text-xl">Official response for building {bin}</h2>
        {data.authorities.some(item => item.building === bin && item.status === "verified") ?
          <CaseworkForm operation="management-response" target={token} button="Submit response for moderation">
            <p className="mt-3">Address the review without naming or speculating about a resident. Keep apartment numbers, contact details and subsidy information private.</p>
            <label className="block">Public response <textarea name="text" className={caseInput} required maxLength={3000} rows={6} /></label>
          </CaseworkForm> : <p className="mt-2">Verified authority for this building is required.</p>}
      </section>}
      <h2 className="display mt-5 text-xl">Response revisions</h2>
      {data.responses.length ? <ul className="mt-2 space-y-2">
        {data.responses.map((item, index) => <li key={index} className="rounded-xl border border-line p-4">
          <p className="font-semibold">Building {item.building} · {item.status}</p>
          <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{item.text}</p>
          {item.reason && <p className="mt-1">{moderationReasons[item.reason] ?? caseReasons[item.reason]}</p>}
        </li>)}
      </ul> : <p className="mt-2">No responses submitted.</p>}
    </>}
  </AccountPage>;
}
