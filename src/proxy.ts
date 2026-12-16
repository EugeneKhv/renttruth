// Sets the Content-Security-Policy of every page with a fresh nonce; see src/lib/security-headers.ts.
import { NextResponse, type NextRequest } from "next/server";
import { contentSecurityPolicy } from "./lib/security-headers.ts";

export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const production = process.env.NODE_ENV === "production";
  // The development server needs eval and its own inline scripts; production gets the strict policy only.
  const policy = production ? contentSecurityPolicy(process.env, nonce)
    : `${contentSecurityPolicy(process.env, nonce).replace("'strict-dynamic'", "'strict-dynamic' 'unsafe-eval'").replace("style-src 'self'", "style-src 'self' 'unsafe-inline'")}`.replace("upgrade-insecure-requests", "");
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = {
  matcher: [{
    source: "/((?!api|_next/static|_next/image|favicon.ico|icon.svg).*)",
    missing: [{ type: "header", key: "next-router-prefetch" }, { type: "header", key: "purpose", value: "prefetch" }],
  }],
};
