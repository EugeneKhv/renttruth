"use client";

import { useRef, useState, type FormEvent } from "react";
import { authRequest } from "../auth-client";

const inputClass = "min-h-12 w-full rounded-lg border border-[#9baea0] bg-white px-3 text-ink";
const buttonClass = "min-h-12 rounded-lg bg-pine px-5 font-semibold text-white hover:bg-[#225941] disabled:opacity-65";

export default function RegistrationForm() {
  const [email, setEmail] = useState("");
  const [mode, setMode] = useState<"register" | "resend-verification">("register");
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, setPending] = useState(false);
  const emailInput = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const body = { email };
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
        {status && <p className="rounded-lg border border-line bg-mint p-3">{status.message}</p>}
      </div>
      <button type="button" onClick={switchMode} disabled={pending}
        className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-pine underline underline-offset-4">
        {mode === "register" ? "Resend verification email" : "Back to registration"}
      </button>
    </>
  );
}
