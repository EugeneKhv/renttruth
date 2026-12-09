"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";

export default function CaseworkForm({ operation, target, kind, button, children, refresh = true }: {
  operation: string; target?: string; kind?: string; button: string; children: ReactNode; refresh?: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [message, setMessage] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || completed) return;
    const data = Object.fromEntries(new FormData(event.currentTarget));
    setPending(true);
    setMessage("");
    try {
      const response = await fetch("/api/reviews/" + operation, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...data, target, kind }),
      });
      const result = await response.json();
      setMessage(result.message);
      if (response.ok) {
        setCompleted(true);
        if (refresh) router.refresh();
      }
    } catch {
      setMessage("Temporarily unavailable. Try again later.");
    } finally {
      setPending(false);
    }
  }
  return <form className="space-y-3" onSubmit={submit}>
    {children}
    <button type="submit" className="min-h-11 rounded-lg bg-pine px-4 font-semibold text-white disabled:opacity-60"
      disabled={pending || completed}>{pending ? "Sending…" : button}</button>
    {message && <p role="status" className="text-sm">{message}</p>}
  </form>;
}
