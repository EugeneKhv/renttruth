"use client";

import { useEffect, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { authRequest, sessionChangedEvent } from "../auth-client";

type SecurityEvent = { occurred_at: string; action: string; actor_source: string };
type AuditState = "confirm" | "ready" | "loading" | "visible" | "expired" | "denied" | "error";

const refreshMs = 10_000;
const labels: Record<string, string> = {
  "bootstrap-admin": "First administrator created",
  "set-role": "Account role changed",
  block: "Account blocked",
  unblock: "Account unblocked",
  "recover-staff": "Staff access recovery initiated",
  "totp-setup": "Authenticator setup started",
  "totp-enabled": "Authenticator enabled",
  "totp-disabled": "Authenticator disabled",
  "totp-sign-in": "Signed in with authenticator",
  "backup-sign-in": "Signed in with recovery code",
  "staff-reauth": "Staff identity confirmed",
  "password-changed": "Account password changed",
};
const sources: Record<string, string> = { account: "Account", operator: "Operator" };
const timeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", dateStyle: "medium", timeStyle: "medium",
});
const input = "min-h-11 w-full rounded-lg border border-line px-3";
const button = "min-h-11 rounded-lg bg-pine px-4 py-2 font-semibold text-white disabled:opacity-60";

export default function SecurityAudit({ canResume }: { canResume: boolean }) {
  const [state, setState] = useState<AuditState>(canResume ? "ready" : "confirm");
  const [viewing, setViewing] = useState(false);
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [confirmationError, setConfirmationError] = useState("");

  function openAudit() {
    setState("loading");
    setViewing(true);
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirming) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const password = String(fields.get("password") ?? "");
    const code = String(fields.get("code") ?? "").trim();
    form.reset();
    setConfirming(true);
    setConfirmationError("");
    const result = await authRequest("staff-reauth", { password, code });
    setConfirming(false);
    if (result.ok && !document.hidden) openAudit();
    else if (result.ok) setState("ready");
    else if (result.signedIn === false) setState("denied");
    else setConfirmationError(result.message);
  }

  useEffect(() => {
    if (!viewing) return;
    const controller = new AbortController();
    let expiryTimer: number | undefined;
    let refreshTimer: number | undefined;

    function stop(next: AuditState) {
      controller.abort();
      window.clearTimeout(expiryTimer);
      window.clearTimeout(refreshTimer);
      setEvents([]);
      setState(next);
      setViewing(false);
    }

    async function load() {
      const started = performance.now();
      try {
        const response = await fetch("/api/auth/staff-security-events", {
          method: "POST", cache: "no-store", signal: controller.signal,
          headers: { "Content-Type": "application/json" }, body: "{}",
        });
        const result = await response.json();
        if (controller.signal.aborted) return;
        if (response.status === 403 && result.reauthRequired === true) return stop("expired");
        if (response.status === 401 || response.status === 403) return stop("denied");
        if (!response.ok || !Array.isArray(result.events) || !Number.isFinite(result.remainingMs)) return stop("error");
        const remaining = Math.min(result.remainingMs, 300_000) - (performance.now() - started);
        if (remaining <= 0) return stop("expired");
        window.clearTimeout(expiryTimer);
        expiryTimer = window.setTimeout(() => stop("expired"), remaining);
        setEvents(result.events);
        setState("visible");
        if (remaining > refreshMs) refreshTimer = window.setTimeout(() => void load(), refreshMs);
      } catch {
        if (!controller.signal.aborted) stop("error");
      }
    }

    function hide() {
      flushSync(() => stop("ready"));
    }
    function hideWhenBackgrounded() {
      if (document.hidden) hide();
    }
    function sessionChanged() {
      flushSync(() => stop("denied"));
    }
    document.addEventListener("visibilitychange", hideWhenBackgrounded);
    window.addEventListener("pagehide", hide);
    window.addEventListener(sessionChangedEvent, sessionChanged);
    if (document.hidden) refreshTimer = window.setTimeout(hide, 0);
    else void load();
    return () => {
      controller.abort();
      window.clearTimeout(expiryTimer);
      window.clearTimeout(refreshTimer);
      document.removeEventListener("visibilitychange", hideWhenBackgrounded);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener(sessionChangedEvent, sessionChanged);
    };
  }, [viewing]);

  return <div className="mt-5 space-y-4 text-sm">
    {(state === "confirm" || state === "expired") && <>
      {state === "expired" && <p role="status" className="font-semibold">Your five-minute access window has expired.</p>}
      <p>Confirm your password and authenticator code to view recent security events.</p>
      <form className="grid max-w-sm gap-3" method="post" action="/api/auth/staff-reauth" onSubmit={confirm}>
        <label className="grid gap-1 font-semibold">Password
          <input name="password" type="password" autoComplete="current-password" maxLength={128} required className={input} />
        </label>
        <label className="grid gap-1 font-semibold">Authenticator code
          <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required className={input} />
        </label>
        <button className={button} disabled={confirming}>{confirming ? "Confirming…" : "Confirm and view events"}</button>
      </form>
      {confirmationError && <p role="alert">{confirmationError}</p>}
    </>}
    {state === "loading" && <p role="status">Loading security events…</p>}
    {state === "denied" && <p role="alert">Security audit access is no longer available for this session.</p>}
    {state === "error" && <p role="alert">Security events could not be loaded. Try again shortly.</p>}
    {(state === "ready" || state === "error") &&
      <button type="button" className={button} onClick={openAudit}>{state === "error" ? "Try again" : "View recent events"}</button>}
    {state === "visible" && (events.length === 0 ? <p role="status">No security events to display.</p> :
      <table className="w-full table-fixed text-left">
        <caption className="sr-only">Recent security events</caption>
        <thead className="border-b border-line">
          <tr><th scope="col" className="w-[37%] px-2 py-2">Time (UTC)</th>
            <th scope="col" className="px-2 py-2">Action</th>
            <th scope="col" className="w-[25%] px-2 py-2">Source</th></tr>
        </thead>
        <tbody>
          {events.map((event, index) => <tr key={index} className="border-b border-line align-top">
            <td className="px-2 py-2"><time dateTime={event.occurred_at}>{timeFormat.format(new Date(event.occurred_at))}</time></td>
            <td className="px-2 py-2">{Object.hasOwn(labels, event.action) ? labels[event.action] : "Security event"}</td>
            <td className="px-2 py-2">{Object.hasOwn(sources, event.actor_source) ? sources[event.actor_source] : "Unknown source"}</td>
          </tr>)}
        </tbody>
      </table>)}
  </div>;
}
