"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { authRequest, sessionChangedEvent } from "../auth-client";

const inputClass = "min-h-11 w-full rounded-lg border border-[#9baea0] px-3";

export default function DeleteAccountPanel({
  twoFactorEnabled, admin, onDeleted,
}: { twoFactorEnabled: boolean; admin: boolean; onDeleted: () => void }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const body = {
      password: String(fields.get("password") ?? ""),
      confirmation: String(fields.get("confirmation") ?? ""),
      ...(twoFactorEnabled ? { code: String(fields.get("code") ?? "").trim() } : {}),
    };
    setPending(true);
    setError("");
    const result = await authRequest("delete-account", body);
    form.reset();
    if (result.ok) {
      onDeleted();
      return;
    }
    setPending(false);
    if (result.signedIn === false) {
      window.dispatchEvent(new Event(sessionChangedEvent));
      router.replace("/sign-in");
      return;
    }
    setError(result.message);
  }

  return (
    <section aria-labelledby="delete-account-title" className="mt-6 border-t border-line pt-5">
      <h2 id="delete-account-title" className="display text-2xl">Delete Account</h2>
      <p id="delete-account-warning" className="mt-2 text-sm text-muted">
        This permanently deletes your RentTruth account and signs you out on all devices. You cannot undo it.
      </p>
      {admin && <p className="mt-2 text-sm text-muted">Another active administrator must remain before you can delete this account.</p>}
      <form onSubmit={submit} method="post" action="/api/auth/delete-account" aria-describedby="delete-account-warning"
        className="mt-3 grid gap-3">
        <div className="grid gap-1">
          <label htmlFor="delete-password" className="text-sm font-semibold">Current password</label>
          <input id="delete-password" name="password" type="password" autoComplete="current-password" required
            maxLength={128} className={inputClass} />
        </div>
        {twoFactorEnabled && <div className="grid gap-1">
          <label htmlFor="delete-code" className="text-sm font-semibold">Authenticator code</label>
          <input id="delete-code" name="code" inputMode="numeric" autoComplete="one-time-code"
            pattern="[0-9]{6}" maxLength={6} required className={inputClass} />
        </div>}
        <div className="grid gap-1">
          <label htmlFor="delete-confirmation" className="text-sm font-semibold">Type DELETE to confirm</label>
          <input id="delete-confirmation" name="confirmation" autoComplete="off" spellCheck={false}
            pattern="DELETE" maxLength={6} required className={inputClass} />
        </div>
        <button type="submit" disabled={pending}
          className="min-h-11 rounded-lg bg-[#8b2626] px-4 font-semibold text-white hover:bg-[#711b1b] disabled:opacity-60">
          {pending ? "Deleting…" : "Permanently delete account"}
        </button>
      </form>
      {error && <p role="alert" className="mt-3 text-sm text-[#8b2626]">{error}</p>}
    </section>
  );
}
