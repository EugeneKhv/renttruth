"use client";

import { useState } from "react";
import { authRequest, sessionChangedEvent } from "../auth-client";

export default function AdminSignOut() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function signOut() {
    setPending(true);
    setError("");
    const result = await authRequest("sign-out", {});
    if (result.ok) {
      window.dispatchEvent(new Event(sessionChangedEvent));
      window.location.replace("/sign-in");
      return;
    }
    setError(result.message);
    setPending(false);
  }

  return <div>
    <button type="button" onClick={signOut} disabled={pending}
      className="min-h-11 text-sm font-semibold text-pine hover:underline disabled:opacity-50">
      {pending ? "Signing out…" : "Sign Out"}
    </button>
    {error && <p role="alert" className="text-sm text-muted">{error}</p>}
  </div>;
}
