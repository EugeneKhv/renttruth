"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { authRequest, sessionChangedEvent } from "./auth-client";

const navLink = "inline-flex min-h-11 items-center font-semibold text-pine hover:underline";

export default function AccountNavigation() {
  const pathname = usePathname();
  const administration = pathname === "/admin" || pathname.startsWith("/admin/");
  const revision = useRef(0);
  const [signedIn, setSignedIn] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (administration) return;
    let active = true;
    async function refresh() {
      const current = ++revision.current;
      const result = await authRequest("session-status", {});
      if (active && current === revision.current && result.ok) setSignedIn(result.signedIn === true);
    }
    void refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener(sessionChangedEvent, refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      window.removeEventListener(sessionChangedEvent, refresh);
    };
  }, [pathname, administration]);

  async function signOut() {
    setPending(true);
    setError("");
    const result = await authRequest("sign-out", {});
    revision.current++;
    if (result.ok) {
      setSignedIn(false);
      window.dispatchEvent(new Event(sessionChangedEvent));
      if (pathname === "/account" || pathname.startsWith("/account/")) {
        window.location.replace("/sign-in");
      }
    }
    else setError(result.message);
    setPending(false);
  }

  if (administration) return null;
  return (
    <nav aria-label="Account" className="border-b border-line bg-paper">
      <div className="frame flex flex-wrap items-center justify-end gap-x-5 text-sm">
        {signedIn ? (
          <>
            <span className="text-muted">Signed in</span>
            <Link href="/account" prefetch={false} aria-current={pathname === "/account" ? "page" : undefined}
              className={navLink}>My Account</Link>
            <button type="button" onClick={signOut} disabled={pending} className={navLink}>
              {pending ? "Signing out…" : "Sign Out"}
            </button>
          </>
        ) : (
          <>
            <Link href="/sign-in" aria-current={pathname === "/sign-in" ? "page" : undefined} className={navLink}>Sign In</Link>
            <Link href="/sign-up" aria-current={pathname === "/sign-up" ? "page" : undefined} className={navLink}>Sign Up</Link>
          </>
        )}
        {error && <p role="alert" className="basis-full pb-2 text-right text-muted">{error}</p>}
      </div>
    </nav>
  );
}
