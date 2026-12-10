"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { buildingIntentDestination, buildingIntentHref, type BuildingIntent } from "@/lib/building-intent";
import { authRequest, sessionChangedEvent } from "./auth-client";

type Mode = "sign-in" | "forgot-password" | "reset-password";
const inputClass = "ui-field";
const linkClass = "inline-flex min-h-11 items-center text-sm font-semibold text-pine underline underline-offset-4";
const action = {
  "sign-in": "Sign In",
  "forgot-password": "Send reset link",
  "reset-password": "Reset password",
};

export default function AccountForm({ mode, intent }: { mode: Mode; intent?: BuildingIntent }) {
  const router = useRouter();
  const resetting = mode === "reset-password";
  const signingIn = mode === "sign-in";
  const token = useRef("");
  const [pending, setPending] = useState(false);
  const [challenge, setChallenge] = useState<"totp" | "backup" | null>(null);
  const [backupAllowed, setBackupAllowed] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (resetting && window.location.hash) {
      token.current = new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";
      window.history.replaceState(window.history.state, "", buildingIntentHref("/reset-password", intent));
    }
  }, [resetting, intent]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = String(data.get("password") ?? "");
    const passwordConfirmation = String(data.get("passwordConfirmation") ?? "");
    if (resetting && !token.current) {
      setResult({ ok: false, message: "This link is invalid or expired. Request a new email." });
      return;
    }
    if (resetting && password !== passwordConfirmation) {
      setResult({ ok: false, message: "The passwords don’t match." });
      form.querySelector<HTMLInputElement>('[name="passwordConfirmation"]')?.focus();
      return;
    }
    const email = String(data.get("email") ?? "");
    setPending(true);
    setResult(null);
    const response = challenge
      ? await authRequest(challenge === "totp" ? "sign-in-totp" : "sign-in-backup",
        { code: String(data.get("code") ?? "").trim() })
      : await authRequest(mode, resetting ? { token: token.current, password, passwordConfirmation }
        : signingIn ? { email, password } : { email, ...(intent && { [intent.kind]: intent.bin }) });
    setResult(response);
    setPending(false);
    if (response.ok) {
      form.reset();
      if (response.secondFactorRequired) {
        setChallenge("totp");
        setBackupAllowed(response.backupAllowed === true);
        return;
      }
      if (resetting) {
        token.current = "";
        window.dispatchEvent(new Event(sessionChangedEvent));
      }
      if (signingIn) router.push(intent ? buildingIntentDestination(intent) : "/");
    }
  }

  return (
    <>
      {!(resetting && result?.ok) && (
        <form method="post" action={`/api/auth/${mode}`} onSubmit={submit} className="mt-6 grid gap-4">
          {challenge && <div className="grid gap-1.5">
            <label htmlFor="code" className="text-sm font-semibold">{challenge === "totp" ? "Authenticator code" : "Recovery code"}</label>
            <input key={challenge} id="code" name="code" autoComplete="one-time-code" required
              inputMode={challenge === "totp" ? "numeric" : "text"} maxLength={challenge === "totp" ? 6 : 32}
              className={inputClass} />
          </div>}
          {!challenge && !resetting && <div className="grid gap-1.5">
            <label htmlFor="email" className="text-sm font-semibold">Email address</label>
            <input id="email" name="email" type="email" autoComplete={signingIn ? "username" : "email"}
              className={inputClass} maxLength={254} required />
          </div>}
          {!challenge && (signingIn || resetting) && <div className="grid gap-1.5">
            <label htmlFor="password" className="text-sm font-semibold">{resetting ? "New password" : "Password"}</label>
            <input id="password" name="password" type="password" autoComplete={resetting ? "new-password" : "current-password"}
              aria-describedby={resetting ? "password-hint" : undefined}
              className={inputClass} minLength={resetting ? 15 : undefined} maxLength={128} required />
            {resetting && <p id="password-hint" className="text-sm text-muted">Use 15 to 128 characters.</p>}
          </div>}
          {resetting && <div className="grid gap-1.5">
            <label htmlFor="password-confirmation" className="text-sm font-semibold">Confirm new password</label>
            <input id="password-confirmation" name="passwordConfirmation" type="password"
              autoComplete="new-password" className={inputClass} minLength={15} maxLength={128} required />
          </div>}
          <button type="submit" disabled={pending}
            className="ui-primary">
            {pending ? "Please wait…" : challenge ? "Verify code" : action[mode]}
          </button>
        </form>
      )}
      <div role="status" className="mt-3 text-sm text-ink">
        {result && <p className="ui-notice">{result.message}</p>}
      </div>
      <div className="mt-3 flex flex-wrap gap-x-4">
        {challenge ? <>
          {backupAllowed && <button type="button" disabled={pending} className={linkClass}
            onClick={() => { setResult(null); setChallenge(challenge === "totp" ? "backup" : "totp"); }}>
            {challenge === "totp" ? "Use a recovery code" : "Use an authenticator code"}
          </button>}
          <button type="button" disabled={pending} className={linkClass}
            onClick={() => { setResult(null); setChallenge(null); }}>Start over</button>
        </> : signingIn ? <>
          <Link href={buildingIntentHref("/forgot-password", intent)} className={linkClass}>Forgot your password?</Link>
          <Link href={buildingIntentHref("/sign-up", intent)} className={linkClass}>Create an account</Link>
        </> : <>
          <Link href={buildingIntentHref("/sign-in", intent)} className={linkClass}>Back to sign in</Link>
          {resetting && !result?.ok && <Link href={buildingIntentHref("/forgot-password", intent)} className={linkClass}>Request a new link</Link>}
        </>}
      </div>
    </>
  );
}
