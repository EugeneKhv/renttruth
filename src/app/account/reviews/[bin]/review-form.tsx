"use client";

import { useState, type FormEvent } from "react";
import { reviewIndicators, reviewSteps, type ReviewEditor } from "@/lib/reviews";

const primary = "min-h-11 rounded-xl bg-pine px-4 py-2 font-semibold text-white disabled:opacity-50";
const secondary = "min-h-11 rounded-xl border border-line px-4 py-2 font-semibold text-pine disabled:opacity-50";
const field = "block w-full rounded-xl border border-line bg-white px-3 py-2";
const skip = "Not applicable / Not sure";
const warning = "Protect your privacy. Leave out apartment numbers, names, contact information, exact dates, and details that could identify you or someone else.";

async function post(operation: string, body: object) {
  return fetch("/api/reviews/" + operation, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
  });
}

export default function ReviewForm({ bin, initial }: { bin: string; initial: ReviewEditor }) {
  const [draft, setDraft] = useState(initial);
  const [preview, setPreview] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState(initial.version ? "Private draft restored." : "");
  const count = draft.scores.filter(score => score !== null && score > 0).length;

  async function save(step: number, showPreview = false) {
    if (pending) return;
    if (showPreview && !draft.body.trim()) {
      setNotice("Add a written review before previewing.");
      return;
    }
    setPending(true);
    try {
      const response = await post("save", { bin, version: draft.version, body: draft.body, scores: draft.scores, step });
      const result = await response.json();
      setNotice(result.message);
      if (response.ok) {
        setDraft({ ...draft, version: result.version, step });
        setPreview(showPreview);
      }
    } catch {
      setNotice("Your draft could not be saved. Try again.");
    } finally { setPending(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    try {
      const response = await post("submit", { bin, version: draft.version });
      const result = await response.json();
      setNotice(result.message);
      if (response.ok) setSubmitted(true);
    } catch {
      setNotice("Your review could not be submitted. Try again.");
    } finally { setPending(false); }
  }

  return <div className="mt-5 space-y-4 text-sm">
    <p role="status" className="text-pine">{notice}</p>
    {submitted ? <p className="text-muted">You can return to this page to prepare another revision. Each revision is reviewed before publication.</p> :
      preview ? <form onSubmit={submit} className="space-y-4">
        <h2 className="display text-2xl">Preview your review</h2>
        <p className="text-muted">{warning} Your submission goes to moderation.</p>
        <p className="whitespace-pre-wrap break-words rounded-xl border border-line bg-paper p-3">{draft.body}</p>
        <dl className="grid gap-2">
          {reviewIndicators.map(({ id, label, descriptions }) => {
            const score = draft.scores[id - 1];
            return <div className="border-b border-line pb-2" key={id}>
              <dt className="font-semibold">{label}</dt>
              <dd>{score !== null && score > 0 ? score + " – " + descriptions[score - 1] : skip}</dd>
            </div>;
          })}
        </dl>
        <p className="text-muted">{count} ratings entered. At least five are needed for the overall rating. You can submit a written review with fewer ratings or none.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondary} disabled={pending} onClick={() => setPreview(false)}>Back to editing</button>
          <button className={primary} disabled={pending}>Submit for moderation</button>
        </div>
      </form> : <form className="space-y-4" onSubmit={event => {
        event.preventDefault();
        void save(Math.min(draft.step + 1, 3), draft.step === 3);
      }}>
        <p className="text-muted">Step {draft.step + 1} of 4</p>
        <h2 className="display text-2xl">{reviewSteps[draft.step]}</h2>
        {draft.previous && <p className="text-muted">You are editing a new revision of your review. A revision goes through moderation separately.</p>}
        <p className="text-muted">Choose a rating from 1 to 5, where 5 is best. You can skip any category. At least five ratings are needed for the overall rating.</p>
        <fieldset disabled={pending} className="space-y-3">
          {reviewIndicators.filter(indicator => indicator.step === draft.step).map(({ id, label, descriptions }) => (
            <label className="block space-y-1 font-semibold" key={id}>{label}
              <select value={draft.scores[id - 1] ?? ""} className={field + " font-normal"} onChange={event => {
                const score = event.target.value === "" ? null : Number(event.target.value);
                setDraft(current => ({ ...current, scores: current.scores.map((value, index) => index === id - 1 ? score : value) }));
              }}>
                <option value="">Choose a rating</option>
                {descriptions.map((description, index) => <option key={description} value={index + 1}>{index + 1} – {description}</option>)}
                <option value={0}>{skip}</option>
              </select>
            </label>
          ))}
          {draft.step === 3 && <>
            <label className="block space-y-1 font-semibold">Written review
              <textarea rows={7} value={draft.body} maxLength={10000} className={field + " font-normal"}
                aria-describedby="review-privacy" onChange={event => setDraft({ ...draft, body: event.target.value })} />
            </label>
            <p id="review-privacy" className="text-muted">{warning} A written review can be submitted without ratings.</p>
          </>}
        </fieldset>
        <div className="flex flex-wrap gap-2">
          {draft.step > 0 && <button type="button" className={secondary} disabled={pending}
            onClick={() => setDraft({ ...draft, step: draft.step - 1 })}>Back</button>}
          <button type="button" className={secondary} disabled={pending} onClick={() => void save(draft.step)}>Save draft</button>
          <button className={primary} disabled={pending}>{draft.step === 3 ? "Preview review" : "Save and continue"}</button>
        </div>
      </form>}
  </div>;
}
