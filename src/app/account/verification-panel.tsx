"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { connections, documents, reasons, stages, type Verification } from "@/lib/residency";

const field = "block w-full rounded-xl border border-line bg-white px-3 py-2";
const button = "min-h-11 rounded-xl bg-pine px-4 py-2 font-semibold text-white disabled:opacity-50";
const secondary = "min-h-11 rounded-xl border border-line px-4 py-2 font-semibold text-pine disabled:opacity-50";
const outcomes = {
  approved: "Approve", needs_more: "Request more evidence", refused: "Decline", suspended: "Suspend", revoked: "Revoke",
};

function call(operation: string, body: object = {}) {
  return fetch("/api/residency/" + operation, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
  });
}

export default function VerificationPanel({ bin, address, staff = false, uploadsEnabled }:
  { bin?: string; address?: string; staff?: boolean; uploadsEnabled: boolean }) {
  const [cases, setCases] = useState<Verification[]>([]);
  const [resident, setResident] = useState("current");
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const refresh = useCallback(async () => {
    const response = await call(staff ? "queue" : "list");
    const result = await response.json();
    if (response.ok) setCases(result.cases);
    else {
      if (staff) setCases([]);
      setNotice(result.message);
    }
  }, [staff]);
  useEffect(() => {
    let active = true;
    void call(staff ? "queue" : "list").then(async response => {
      const result = await response.json();
      if (!active) return;
      if (response.ok) setCases(result.cases);
      else setNotice(result.message);
    }).catch(() => {
      if (active) setNotice("Applications could not be loaded.");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [staff]);

  async function perform(request: Promise<Response>, download = false, recusedCase?: string) {
    setPending(true);
    setNotice("");
    try {
      const response = await request;
      if (download && response.ok) {
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement("a");
        link.href = url;
        link.download = response.headers.get("Content-Type") === "application/pdf" ? "evidence.pdf" : "evidence.png";
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        const result = await response.json();
        setNotice(result.message);
        if (response.ok && recusedCase) setCases(current => current.filter(item => item.id !== recusedCase));
        if (response.ok || (staff && [401, 403, 404].includes(response.status))) await refresh();
      }
    } catch { setNotice("The request could not be completed. Try again."); }
    finally { setPending(false); }
  }

  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void perform(call("begin", { bin, kind: resident, departure: resident === "former" ? form.get("departure") : null,
      document: form.get("document"), linkage: form.get("linkage") }));
  }

  function upload(event: FormEvent<HTMLFormElement>, caseId: string) {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get("document");
    if (!(file instanceof File) || !file.size || file.size > 10_000_000) {
      setNotice("Choose a PDF, JPEG or PNG document up to 10 MB.");
      return;
    }
    form.reset();
    void perform(fetch("/api/residency/upload", {
      method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Residency-Case": caseId },
      body: file, cache: "no-store",
    }));
  }

  return <div className="mt-6 space-y-5 text-sm">
    <p className="text-muted">{staff ? "Only checks assigned to your staff account appear here." : "Your applications and files are private."}</p>
    {!uploadsEnabled && <p className="rounded-xl border border-line bg-paper p-3">Document handling is temporarily unavailable.</p>}
    <p role="status" className="text-pine">{notice || (loading ? "Loading applications..." : "")}</p>
    {!staff && bin && !loading && !cases.some(item => item.bin === bin) && (
      <form onSubmit={start} className="space-y-3 rounded-xl border border-line p-4">
        <h2 className="display text-xl">{address || "Selected building"}</h2>
        <label className="block">Residence status
          <select className={field} value={resident} onChange={event => setResident(event.target.value)}>
            <option value="current">Current resident</option><option value="former">Former resident</option>
          </select>
        </label>
        {resident === "former" && <label className="block">Move-out date
          <input type="date" name="departure" className={field} required />
          <span className="text-muted">Apply within 24 months of moving out.</span>
        </label>}
        <label className="block">Document type
          <select className={field} name="document">
            {Object.entries(documents).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
        </label>
        <label className="block">How the evidence connects you to the building
          <select className={field} name="linkage">
            {Object.entries(connections).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
        </label>
        <p className="text-muted">Keep your name, building address and relevant dates visible. An address or verified email alone does not prove residence.</p>
        <button disabled={pending} className={button}>Start application</button>
      </form>
    )}
    {!cases.length && !loading && (!bin || staff) && <p className="text-muted">{staff ? "No assigned checks." : "No applications yet. Choose a building to start."}</p>}
    {cases.map(item => {
      const draft = !staff && ["draft", "needs_more"].includes(item.stage);
      return <article key={item.id} className="space-y-3 rounded-xl border border-line p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="display text-xl">{stages[item.stage]}{item.kind === "appeal" ? " (appeal)" : ""}</h2>
          {item.bin && <Link href={"/buildings/" + item.bin} className="text-pine underline">View building</Link>}
        </div>
        <p className="text-muted">{documents[item.document_kind]} / {item.resident_kind === "former" ? "Former resident" : "Current resident"}</p>
        {staff && <p className="text-muted">{connections[item.linkage]}{item.departure && " Move-out date: " + item.departure}</p>}
        {item.reason && <p>{reasons[item.reason]}</p>}
        <ul className="space-y-2">
          {item.documents.map((doc, index) => <li key={doc.id} className="flex flex-wrap items-center justify-between gap-2">
            <span>Document {index + 1}</span>
            {staff ? <button type="button" className={secondary} disabled={pending || !uploadsEnabled}
              onClick={() => void perform(call("download", { documentId: doc.id }), true)}>Download document {index + 1}</button>
              : draft && <button type="button" className={secondary} disabled={pending || !uploadsEnabled}
                onClick={() => void perform(call("discard", { caseId: item.id, documentId: doc.id }))}>Remove document {index + 1}</button>}
          </li>)}
        </ul>
        {draft && <>
          <p className="text-muted">Permanently cover account numbers, payment amounts, signatures and information about other people. Export a flattened copy and check every page. Do not upload a passport, driver license, SSN or immigration information.</p>
          <form className="space-y-2" onSubmit={event => upload(event, item.id)}>
            <label className="block">Evidence file
              <input className={field} name="document" type="file" accept=".pdf,.jpg,.jpeg,.png" required disabled={!uploadsEnabled || pending} />
            </label>
            <p className="text-muted">Up to three files. PDF, JPEG or PNG, 10 MB each.</p>
            <button className={secondary} disabled={pending || !uploadsEnabled}>Upload document</button>
          </form>
          <button type="button" className={button} disabled={pending || !item.documents.length}
            onClick={() => void perform(call("submit", { caseId: item.id }))}>Submit for review</button>
        </>}
        {!staff && item.can_appeal && <button type="button" className={secondary} disabled={pending}
          onClick={() => void perform(call("appeal", { caseId: item.id }))}>Request an independent review</button>}
        {staff && <DecisionForm item={item} pending={pending} onDecision={(body) => void perform(call("decide", body))} />}
        {staff && <details>
          <summary className="cursor-pointer font-semibold text-pine">Recuse from this case</summary>
          <form className="mt-2 space-y-2" onSubmit={event => {
            event.preventDefault();
            const reason = new FormData(event.currentTarget).get("reason");
            void perform(call("recuse", { caseId: item.id, reason }), false, item.id);
          }}>
            <label className="block">Conflict category
              <select name="reason" className={field} defaultValue="" required>
                <option value="" disabled>Select a category</option>
                <option value="personal">Personal conflict</option>
                <option value="business">Business conflict</option>
              </select>
            </label>
            <button className={secondary} disabled={pending}>Confirm recusal</button>
          </form>
        </details>}
      </article>;
    })}
    {!staff && <Link href="/" className="text-pine underline">Find a building</Link>}
  </div>;
}

function DecisionForm({ item, pending, onDecision }: { item: Verification; pending: boolean; onDecision: (body: object) => void }) {
  const [selected, setSelected] = useState("");
  const actions = item.stage === "submitted" ? Object.keys(outcomes) as (keyof typeof outcomes)[]
    : item.stage === "approved" ? ["suspended", "revoked"] as const : item.stage === "suspended" ? ["revoked"] as const : [];
  if (!actions.length) return null;
  const choice = actions.find(value => value === selected) ?? actions[0];
  return <form className="space-y-2" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    onDecision({ caseId: item.id, decision: choice, reason: form.get("reason"),
      confirmed: form.has("confirmed"), corroborated: form.has("corroborated") });
  }}>
    <label className="block">Decision
      <select className={field} value={choice} onChange={event => setSelected(event.target.value)}>
        {actions.map(value => <option value={value} key={value}>{outcomes[value]}</option>)}
      </select>
    </label>
    {choice === "approved" ? <>
      <input type="hidden" name="reason" value="confirmed" />
      <label className="flex gap-2"><input type="checkbox" name="confirmed" required />
        I checked the applicant&#39;s link to the document, building and occupancy dates, including independent corroboration where needed.
      </label>
      {item.document_kind === "other_official" && <label className="flex gap-2">
        <input type="checkbox" name="corroborated" required /> I independently corroborated this correspondence and verified its source.
      </label>}
    </> : <label className="block">Reason
      <select name="reason" className={field}>
        {Object.entries(reasons).filter(([key]) => key !== "confirmed" && key !== "recovery").map(([key, label]) => <option value={key} key={key}>{label}</option>)}
      </select>
    </label>}
    <button className={button} disabled={pending}>Record decision</button>
  </form>;
}
