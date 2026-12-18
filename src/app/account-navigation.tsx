"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { authRequest, sessionChangedEvent } from "./auth-client";

const navLink = "inline-flex min-h-11 items-center font-semibold text-pine hover:underline";

function isAdministration(path: string) {
  return path === "/admin" || path.startsWith("/admin/");
}

export default function AccountNavigation() {
  const pathname = usePathname();
  const administration = isAdministration(pathname);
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
    <header className="relative z-10 border-b border-line bg-paper">
      <div className="frame flex min-h-16 flex-wrap items-center justify-between gap-x-5 text-sm">
        <Link href="/" className="inline-flex min-h-11 items-center gap-2.5 text-xl font-bold tracking-tight text-pine">
          <span className="grid size-9 place-items-center rounded-[10px] bg-pine text-white">
            <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-4h6v4M9 10h1m4 0h1m-6 3h1m4 0h1" />
            </svg>
          </span>
          RentInside
        </Link>
        <nav aria-label="Main navigation" className="flex flex-wrap items-center gap-x-4 sm:mr-auto">
          <Link href="/#building-address" className={navLink}>Building search</Link>
          {pathname === "/" && <a href="#write-review" className={navLink}>Write a review</a>}
        </nav>
        <nav aria-label="Account" className="flex flex-wrap items-center gap-x-4">
        {signedIn ? (
          <>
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
        </nav>
        {error && <p role="alert" className="ui-notice mb-2 basis-full">{error}</p>}
      </div>
    </header>
  );
}

export function SiteFooter() {
  if (isAdministration(usePathname())) return null;
  return <footer className="border-t border-line">
    <div className="frame flex flex-wrap items-center justify-between gap-x-6 py-3 text-sm">
      <Link href="/" className={navLink}>RentInside</Link>
      <nav aria-label="About RentInside" className="flex flex-wrap gap-x-5">
        <Link href="/#how-it-works" className={navLink}>How it works</Link>
        <Link href="/#categories" className={navLink}>What renters review</Link>
        <Link href="/#mission" className={navLink}>Our mission</Link>
      </nav>
      <a href="#page-top" className={navLink}>Back to top</a>
    </div>
  </footer>;
}
