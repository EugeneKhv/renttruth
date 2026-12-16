/**
 * Production HTTP security headers. Pure, so that tests and next.config.ts read the same code.
 *
 * Scripts: a per-request nonce with 'strict-dynamic' (src/proxy.ts), never 'unsafe-inline'. Next puts the nonce on its own scripts, so
 * every page is rendered per request (the root layout waits for the request). Styles: 'self' only; inline style ATTRIBUTES
 * (a few bar widths set by React) are allowed through style-src-attr, which cannot inject a <style> element or a stylesheet.
 * Map: MapLibre needs blob: workers and images; its network access is limited to the operator's allowed origins, and
 * because the list is in connect-src and img-src, a redirect from an allowed origin to any other origin is refused by
 * the browser too. The origins are read when the application is built.
 */
import { readMapConfig } from "./map-config.ts";

/** The CSP of one request; the development server also needs eval and inline scripts of its own tools. */

export function contentSecurityPolicy(environment: Record<string, string | undefined>, nonce: string) {
  const map = readMapConfig(environment);
  const origins = map.mode === "style" ? map.allowedOrigins : [];
  const list = (...base: string[]) => [...base, ...origins].join(" ");
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    `img-src ${list("'self'", "data:", "blob:")}`,
    "font-src 'self'",
    `connect-src ${list("'self'")}`,
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

export function securityHeaders(production: boolean) {
  const headers = [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()" },
    { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
    { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  ];
  // Browsers ignore HSTS on plain http; a development server must keep working on http.
  if (production) headers.push({ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" });
  return headers;
}
