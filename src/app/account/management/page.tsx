import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { binId } from "@/lib/nyc-search";
import { readAccountSession } from "@/lib/server/auth-account";
import { listMyCasework } from "@/lib/server/review-editor";
import { caseInput, caseReasons, type MyCasework } from "@/lib/review-casework";
import { moderationReasons, moderationStatuses } from "@/lib/review-moderation";
import AccountPage from "../../account-page";
import CaseworkForm from "../../casework-form";

export const metadata = { title: "Management representation | RentInside" };

export const dynamic = "force-dynamic";

type Authority = MyCasework["authorities"][number];
const authorityStatuses = {
  pending: { label: "Pending review", detail: "RentInside is checking this request. You can submit responses after verification." },
  verified: { label: "Verified", detail: "You can submit official responses for this building." },
  suspended: { label: "Suspended", detail: "Official responses are paused while this authority is suspended." },
  revoked: { label: "Revoked", detail: "This authority has been withdrawn. You can no longer submit responses for this building." },
};

function authorityStatus(authority: Authority) {
  return authority.closedWithoutApproval
    ? { label: "Declined", detail: "This request was closed without granting authority. You cannot submit official responses for this building." }
    : authorityStatuses[authority.status];
}

function AuthorityRequest({ bin }: { bin: string | null }) {
  return <>
    <p className="mt-3 text-muted">RentInside checks your role through an independently verified business contact.</p>
    <div className="mt-4">
      <CaseworkForm operation="management-authority" button="Request verification">
        <label className="block">Building BIN <input name="bin" className={caseInput} required pattern="[1-5][0-7][0-9]{5}" defaultValue={bin ?? ""} /></label>
        <label className="block">Public organization name <input name="text" className={caseInput} minLength={2} maxLength={120} required /></label>
      </CaseworkForm>
    </div>
  </>;
}

export default async function ManagementPage({ searchParams }: PageProps<"/account/management">) {
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session) redirect("/sign-in");
  const query = await searchParams;
  const bin = typeof query.bin === "string" ? binId(query.bin) : null;
  const token = typeof query.review === "string" && /^[a-f0-9-]{36}$/i.test(query.review) ? query.review : null;
  const data = await listMyCasework(session.session.id).catch(() => null);
  if (!data) return <AccountPage title="Management representation">
    <p className="mt-3">Management representation is temporarily unavailable.</p>
  </AccountPage>;
  const selected = bin ? data.authorities.find(item => item.building === bin) : undefined;
  const verified = data.authorities.filter(item => item.status === "verified" && item.building);
  const showResponses = verified.length > 0 || data.responses.length > 0;

  return <AccountPage title="Management representation" accountSection="/account/management">
      {bin && token && <section className="mt-6 ui-card p-4">
        <h2 className="display text-xl">Official response for building {bin}</h2>
        {selected?.status === "verified" ? <>
          <Link href={`/buildings/${bin}#resident-reviews`} className="mt-2 inline-block text-sm font-semibold text-pine underline">Read the building’s published reviews</Link>
          <CaseworkForm operation="management-response" target={token} button="Submit response for moderation">
            <p className="mt-3">Address the review without naming or speculating about a resident. Keep apartment numbers, contact details and subsidy information private.</p>
            <label className="block">Public response <textarea name="text" className={caseInput} required maxLength={3000} rows={6} /></label>
          </CaseworkForm>
        </> : <p className="mt-2">Verified authority for this building is required.</p>}
      </section>}
      {verified.length > 0 && !(bin && token && selected?.status === "verified") && <section className="mt-5">
        <h2 className="display text-xl">Write an official response</h2>
        <p className="mt-2 text-sm text-muted">Open a published review and choose Submit a management response.</p>
        <ul className="mt-2 space-y-2">
          {verified.map(item => <li key={item.building}>
            <Link href={`/buildings/${item.building}#resident-reviews`} className="font-semibold text-pine underline">
              Read reviews for building {item.building}
            </Link>
          </li>)}
        </ul>
      </section>}
      {showResponses && <section className="mt-5">
        <h2 className="display text-xl">Response revisions</h2>
        {data.responses.length ? <ul className="mt-2 space-y-2">
          {data.responses.map((item, index) => <li key={index} className="ui-card p-4">
            <p className="font-semibold">Building {item.building ?? "unavailable"} · {moderationStatuses[item.status] ?? "Decision recorded"}</p>
            <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{item.text}</p>
            {item.reason && <p className="mt-1">{moderationReasons[item.reason] ?? caseReasons[item.reason]}</p>}
          </li>)}
        </ul> : <p className="mt-2">No responses submitted.</p>}
      </section>}
      <section className="mt-5">
        <h2 className="display text-xl">Verification status</h2>
        {data.authorities.length ? <ul className="mt-2 space-y-2">
          {data.authorities.map(item => {
            const status = authorityStatus(item);
            return <li key={item.building ?? item.organization} className="ui-card p-4">
              <p className="font-semibold wrap-anywhere">{item.organization} · Building {item.building ?? "unavailable"}</p>
              <p className="mt-1 font-semibold text-pine">{status.label}</p>
              <p className="mt-1 text-sm text-muted">{status.detail}</p>
            </li>;
          })}
        </ul> : <p className="mt-2">No requests submitted.</p>}
      </section>
      {selected ? <Link href="/account/management" className="mt-4 inline-block font-semibold text-pine underline">
        Request authority for another building
      </Link> : !bin && data.authorities.length ? <details className="mt-5 ui-card p-4">
        <summary className="cursor-pointer font-semibold text-pine">Request authority for another building</summary>
        <AuthorityRequest bin={null} />
      </details> : <section className="mt-5 ui-card p-4">
        <h2 className="display text-xl">Request building authority</h2>
        <AuthorityRequest bin={bin} />
      </section>}
  </AccountPage>;
}
