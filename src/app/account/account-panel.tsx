"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { authRequest, sessionChangedEvent, type AccountDetails } from "../auth-client";
import TotpPanel from "./totp-panel";
import DeleteAccountPanel from "./delete-account-panel";

const buttonClass = "min-h-11 rounded-lg border border-line px-3 text-sm font-semibold text-pine hover:bg-mint disabled:opacity-60";
const passwordFields = [
  { name: "currentPassword", label: "Current password", autoComplete: "current-password" },
  { name: "password", label: "New password", autoComplete: "new-password" },
  { name: "passwordConfirmation", label: "Confirm new password", autoComplete: "new-password" },
];
const formatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

function Time({ value }: { value: string }) {
  return <time dateTime={value}>{formatter.format(new Date(value))}</time>;
}

export default function AccountPanel() {
  const router = useRouter();
  const revision = useRef(0);
  const erased = useRef(false);
  const [account, setAccount] = useState<AccountDetails | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [readError, setReadError] = useState("");
  const [deleted, setDeleted] = useState(false);

  const load = useCallback(async () => {
    if (erased.current) return;
    const current = ++revision.current;
    const result = await authRequest("account-details", {});
    if (current !== revision.current) return;
    if (result.signedIn === false) {
      setAccount(null);
      router.replace("/sign-in");
    } else if (result.ok && result.account) {
      setAccount(result.account);
      setReadError("");
    } else {
      setAccount(null);
      setReadError(result.message);
    }
  }, [router]);

  useEffect(() => {
    let active = true;
    function hide() {
      revision.current++;
      flushSync(() => setAccount(null));
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) void load();
    }
    queueMicrotask(() => { if (active) void load(); });
    window.addEventListener("focus", load);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    window.addEventListener(sessionChangedEvent, load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener(sessionChangedEvent, load);
    };
  }, [load]);

  async function submit(operation: string, body: Record<string, string>, form?: HTMLFormElement) {
    if (pending) return;
    setPending(true);
    const result = await authRequest(operation, body);
    setMessage(result.message);
    if (result.signedIn === false) {
      revision.current++;
      setAccount(null);
      window.dispatchEvent(new Event(sessionChangedEvent));
      router.replace("/sign-in");
    } else if (result.ok || operation === "end-session") {
      if (result.ok) form?.reset();
      await load();
    }
    setPending(false);
  }

  function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const passwords = Object.fromEntries(passwordFields.map(({ name }) => [name, String(fields.get(name) ?? "")]));
    if (passwords.password !== passwords.passwordConfirmation) {
      setMessage("The new passwords don’t match.");
      form.querySelector<HTMLInputElement>('[name="passwordConfirmation"]')?.focus();
      return;
    }
    void submit("change-password", passwords, form);
  }

  function finishDeletion() {
    erased.current = true;
    revision.current++;
    setAccount(null);
    setDeleted(true);
    window.dispatchEvent(new Event(sessionChangedEvent));
  }

  if (deleted) return (
    <div className="mt-4">
      <p role="status" className="text-muted">Your account has been deleted.</p>
      <Link href="/" className="mt-3 inline-flex min-h-11 items-center font-semibold text-pine underline">Back to RentTruth</Link>
    </div>
  );

  if (!account) return (
    <div className="mt-4 text-sm text-muted">
      <p role="status">{readError || "Loading your account…"}</p>
      {readError && <button type="button" className={buttonClass} onClick={load}>Try again</button>}
    </div>
  );

  return (
    <>
      <dl className="mt-5 grid gap-3 text-sm">
        <div><dt className="font-semibold">Email</dt><dd className="text-muted break-all">{account.email}</dd></div>
        <div><dt className="font-semibold">Email status</dt><dd className="text-muted">{account.emailVerified ? "Verified" : "Unverified"}</dd></div>
        <div><dt className="font-semibold">Account created</dt><dd className="text-muted"><Time value={account.createdAt} /></dd></div>
      </dl>

      <p role="status" className="mt-4 rounded-lg text-sm text-pine">{message}</p>
      <section aria-labelledby="sessions-title" className="mt-5 border-t border-line pt-5">
        <h2 id="sessions-title" className="display text-2xl">Active sessions</h2>
        <ul className="mt-3 grid gap-2">
          {account.sessions.map(session => (
            <li key={session.handle} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line p-3">
              <div>
                <p className="text-sm font-semibold">{session.browser}{session.current && <span className="ml-2 text-pine">Current session</span>}</p>
                <p className="mt-1 text-sm text-muted">Last active <Time value={session.lastActivity} /></p>
              </div>
              <button type="button" disabled={pending} className={buttonClass}
                aria-label={session.current ? "End current session" : `End session in ${session.browser}`}
                onClick={() => submit("end-session", { handle: session.handle })}>End session</button>
            </li>
          ))}
        </ul>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={pending || !account.sessions.some(item => !item.current)}
            onClick={() => submit("end-other-sessions", {})}>End other sessions</button>
          <button type="button" className={buttonClass} disabled={pending}
            onClick={() => submit("end-all-sessions", {})}>Sign out on all devices</button>
        </div>
      </section>

      <section aria-labelledby="password-title" className="mt-6 border-t border-line pt-5">
        <h2 id="password-title" className="display text-2xl">Change password</h2>
        <p id="new-password-hint" className="mt-2 text-sm text-muted">Use 15 to 128 characters. Changing your password signs out your other sessions.</p>
        <form action="/api/auth/change-password" method="post" className="mt-3 grid gap-3" onSubmit={changePassword}>
          {passwordFields.map(({ name, label, autoComplete }) => (
            <div key={name} className="grid gap-1">
              <label htmlFor={name} className="text-sm font-semibold">{label}</label>
              <input id={name} name={name} autoComplete={autoComplete} type="password" required maxLength={128}
                minLength={name === "currentPassword" ? undefined : 15}
                aria-describedby={name === "currentPassword" ? undefined : "new-password-hint"}
                className="min-h-12 w-full rounded-lg border border-[#9baea0] bg-white px-3 text-ink" />
            </div>
          ))}
          <button type="submit" disabled={pending}
            className="min-h-12 rounded-lg bg-pine px-5 font-semibold text-white hover:bg-[#225941] disabled:opacity-65">Change password</button>
        </form>
      </section>
      <TotpPanel enabled={account.twoFactorEnabled} staff={account.role !== "user"} />
      <DeleteAccountPanel twoFactorEnabled={account.twoFactorEnabled} admin={account.role === "admin"} onDeleted={finishDeletion} />
    </>
  );
}
