"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { buildingIntentHref, type BuildingIntent } from "@/lib/building-intent";
import { authRequest } from "../auth-client";

export default function VerificationForm({ intent }: { intent?: BuildingIntent }) {
  const token = useRef("");
  const setupToken = useRef("");
  const [confirmed, setConfirmed] = useState(false);
  const [finished, setFinished] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    function readVerificationLink() {
      if (!window.location.hash) return;
      token.current = new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";
      window.history.replaceState(window.history.state, "", buildingIntentHref("/verify-email", intent));
      setResult(null);
    }
    readVerificationLink();
    window.addEventListener("hashchange", readVerificationLink);
    return () => window.removeEventListener("hashchange", readVerificationLink);
  }, [intent]);

  async function verify() {
    if (!token.current) {
      setResult({ ok: false, message: "Open the verification link in your original email again, or request a new verification email." });
      return;
    }
    setPending(true);
    const response = await authRequest("verify-email", { token: token.current });
    if (response.ok && response.setupToken) {
      setupToken.current = response.setupToken;
      token.current = "";
      setConfirmed(true);
    }
    setResult(response);
    setPending(false);
  }

  async function setPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const fields = new FormData(event.currentTarget);
    const password = String(fields.get("password") ?? "");
    const passwordConfirmation = String(fields.get("passwordConfirmation") ?? "");
    if (password !== passwordConfirmation) {
      setResult({ ok: false, message: "The passwords don’t match." });
      return;
    }
    setPending(true);
    const response = await authRequest("set-registration-password", { token: setupToken.current, password, passwordConfirmation });
    if (response.ok) {
      setupToken.current = "";
      setFinished(true);
    }
    setResult(response);
    setPending(false);
  }

  return (
    <>
      {!confirmed && <button type="button" onClick={verify} disabled={pending}
        className="mt-5 ui-primary hover:bg-[#225941] disabled:opacity-65">
        {pending ? "Verifying…" : "Verify email"}
      </button>}
      <p role="status" className="mt-3 text-sm text-muted">{result?.message}</p>
      {confirmed && !finished && (
        <form method="post" action="/api/auth/set-registration-password" onSubmit={setPassword} className="mt-4 grid gap-3">
          <label htmlFor="registration-password">Password</label>
          <input id="registration-password" name="password" type="password" autoComplete="new-password"
            required minLength={15} maxLength={128} aria-describedby="registration-password-hint"
            className="ui-field" />
          <p id="registration-password-hint" className="text-sm text-muted">Use 15 to 128 characters.</p>
          <label htmlFor="registration-confirmation">Confirm password</label>
          <input id="registration-confirmation" name="passwordConfirmation" type="password" autoComplete="new-password"
            required minLength={15} maxLength={128} className="ui-field" />
          <button type="submit" disabled={pending} className="ui-primary">
            Set password
          </button>
        </form>
      )}
      <Link href={buildingIntentHref(finished ? "/sign-in" : "/sign-up", intent)}
        className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-pine underline underline-offset-4">
        {finished ? "Sign in" : "Request a new verification email"}
      </Link>
    </>
  );
}
