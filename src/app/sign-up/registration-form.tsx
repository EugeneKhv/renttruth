"use client";

import { useRef, useState, type FormEvent } from "react";
import type { BuildingIntent } from "@/lib/building-intent";
import { authRequest } from "../auth-client";

const inputClass = "ui-field";
const buttonClass = "ui-primary";

export default function RegistrationForm({ intent }: { intent?: BuildingIntent }) {
  const [email, setEmail] = useState("");
  const [mode, setMode] = useState<"register" | "resend-verification">("register");
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, setPending] = useState(false);
  const emailInput = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const body = intent ? { email, [intent.kind]: intent.bin } : { email };
    setPending(true);
    setStatus(null);
    const result = await authRequest(mode, body);
    setStatus(result);
    if (result.ok) {
      form.reset();
      setMode("resend-verification");
    }
    setPending(false);
  }

  function switchMode() {
    setStatus(null);
    setMode(mode === "register" ? "resend-verification" : "register");
    emailInput.current?.focus();
  }

  return (
    <>
      <form method="post" action={`/api/auth/${mode}`} onSubmit={submit} className="mt-6 grid gap-4">
        <div className="grid gap-1.5">
          <label htmlFor="email" className="text-sm font-semibold">Email address</label>
          <input ref={emailInput} id="email" name="email" type="email" autoComplete="email"
            className={inputClass} required maxLength={254} value={email}
            onChange={event => setEmail(event.target.value)} />
        </div>
        <button type="submit" disabled={pending} className={buttonClass}>
          {pending ? "Sending…" : "Send verification email"}
        </button>
      </form>
      <div role="status" className="mt-3 text-sm text-ink">
        {status && <p className="ui-notice">{status.message}</p>}
      </div>
      <button type="button" onClick={switchMode} disabled={pending}
        className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-pine underline underline-offset-4">
        {mode === "register" ? "Resend verification email" : "Back to registration"}
      </button>
    </>
  );
}
