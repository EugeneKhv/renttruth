"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function WithdrawReview({ reviewId, revisionId }: { reviewId: string; revisionId: string }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  async function withdraw() {
    setPending(true);
    try {
      const response = await fetch("/api/reviews/withdraw", { method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reviewId, revisionId }) });
      const result = await response.json();
      setNotice(result.message);
      if (response.ok) {
        setConfirming(false);
        router.refresh();
      }
    } catch { setNotice("The review could not be withdrawn."); }
    finally { setPending(false); }
  }
  return <div className="space-y-2">
    {confirming ? <>
      <p>Withdraw this review and cancel any revision awaiting moderation?</p>
      <button type="button" disabled={pending} onClick={() => void withdraw()} className="mr-4 font-semibold text-pine underline">Confirm withdrawal</button>
      <button type="button" disabled={pending} onClick={() => setConfirming(false)} className="text-pine underline">Cancel</button>
    </> : <button type="button" onClick={() => setConfirming(true)} className="font-semibold text-pine underline">Withdraw review</button>}
    <p role="status" className="text-pine">{notice}</p>
  </div>;
}
