"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { authRequest, sessionChangedEvent } from "../auth-client";

const inputClass = "min-h-11 w-full rounded-lg border border-[#9baea0] px-3";

export default function TotpPanel({ enabled, staff }: { enabled: boolean; staff: boolean }) {
  const router = useRouter();
  const [setup, setSetup] = useState<{ key: string; codes: string[] } | null>(null);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const password = String(fields.get("password") ?? "");
    const code = String(fields.get("code") ?? "").trim();
    setPending(true);
    const result = await (setup ? authRequest("totp-enable", { code })
      : enabled ? authRequest("totp-disable", { password, code })
        : authRequest("totp-setup", { password }));
    setPending(false);
    setMessage(result.message);
    if (result.totp) {
      const key = new URL(result.totp.uri).searchParams.get("secret");
      if (key) {
        form.reset();
        setSetup({ key, codes: result.totp.backupCodes });
      }
    }
    if (result.signedIn === false) {
      setSetup(null);
      window.dispatchEvent(new Event(sessionChangedEvent));
      router.replace("/sign-in");
    }
  }

  return (
    <section aria-labelledby="totp-title" className="mt-6 border-t border-line pt-5">
      <h2 id="totp-title" className="display text-2xl">Two-factor authentication</h2>
      <p className="mt-2 text-sm text-muted">
        {staff ? "An authenticator app is required for staff accounts. Contact an operator for recovery."
          : enabled ? "Your authenticator app is enabled." : "Use an authenticator app to protect your account."}
      </p>
      {!staff && <form className="mt-3 grid gap-3" onSubmit={submit} method="post"
        action={setup ? "/api/auth/totp-enable" : enabled ? "/api/auth/totp-disable" : "/api/auth/totp-setup"}>
        {setup ? <>
          <p className="text-sm">Add this key to your authenticator app, then enter its six-digit code.</p>
          <code className="break-all rounded-lg bg-mint p-3">{setup.key}</code>
          <p className="text-sm font-semibold">Recovery codes</p>
          <p className="text-sm">Save these codes in a safe place. Each code can be used once.</p>
          <ul className="grid grid-cols-2 gap-2 rounded-lg bg-mint p-3 font-mono text-sm">
            {setup.codes.map(code => <li key={code}>{code}</li>)}
          </ul>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" required /> I saved my recovery codes.
          </label>
        </> : <>
          <label htmlFor="totp-password" className="text-sm font-semibold">Password</label>
          <input id="totp-password" name="password" type="password" autoComplete="current-password" required
            maxLength={128} className={inputClass} />
        </>}
        {(setup || enabled) && <>
          <label htmlFor="totp-code" className="text-sm font-semibold">Authenticator code</label>
          <input id="totp-code" name="code" inputMode="numeric" autoComplete="one-time-code"
            pattern="[0-9]{6}" maxLength={6} required className={inputClass} />
        </>}
        <button type="submit" disabled={pending} className="min-h-11 rounded-lg bg-pine px-4 font-semibold text-white disabled:opacity-60">
          {setup ? "Confirm setup" : enabled ? "Turn off two-factor authentication" : "Set up authenticator"}
        </button>
      </form>}
      <p role="status" className="mt-2 text-sm text-muted">{message}</p>
    </section>
  );
}
