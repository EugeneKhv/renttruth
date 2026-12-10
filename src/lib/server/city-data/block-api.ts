// HTTP behaviour of /api/buildings/[bin]/blocks/[block].
// GET reads the cache only; POST may call the external source.
import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";
import { WindowBudget } from "./limits.ts";
import type { BlockService } from "./service.ts";

export function clientNetwork(ip: string) {
  if (!isIPv6(ip) || ip.includes(".")) return ip;
  const [head, tail] = ip.split("%")[0].toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":") + "::/64";
}

export function createBlockApi(options: {
  service: BlockService;
  /** Canonical site origin; POST from any other origin is refused. */
  origin: string | null;
  loadsPerClientPerMinute?: number;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const clients = new Map<string, WindowBudget>();

  function reply(body: unknown, status: number, retryAfter?: number) {
    const headers: Record<string, string> = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };
    if (retryAfter) headers["Retry-After"] = String(retryAfter);
    return Response.json(body, { status, headers });
  }

  // X-Real-IP is overwritten by our nginx. Only a hash is kept, in memory.
  function clientKey(request: Request) {
    const ip = request.headers.get("x-real-ip")?.slice(0, 64) || "unknown";
    return createHash("sha256").update(clientNetwork(ip)).digest("base64url").slice(0, 22);
  }

  function sameOrigin(request: Request) {
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    if (site !== null && site !== "same-origin") return false;
    if (origin !== null) return origin === (options.origin ?? new URL(request.url).origin);
    return site === "same-origin";
  }

  function clientWaitMs(client: string) {
    let budget = clients.get(client);
    if (!budget) {
      if (clients.size >= 2_000) clients.delete(clients.keys().next().value!);
      clients.set(client, budget = new WindowBudget(options.loadsPerClientPerMinute ?? 60, 60_000, now));
    }
    const wait = budget.waitMs();
    if (!wait) budget.consume();
    return wait;
  }

  return async function handle(request: Request, params: { bin: string; block: string }) {
    const mode = request.method === "POST" ? "load" : "cached";
    // No filters, URLs or coordinates are accepted from the client.
    if (new URL(request.url).search) return reply({ error: "invalid_request" }, 400);
    const client = clientKey(request);
    if (mode === "load") {
      if (!sameOrigin(request)) return reply({ error: "forbidden" }, 403);
      const length = request.headers.get("content-length");
      if ((length !== null && length !== "0") || request.headers.has("transfer-encoding")) {
        return reply({ error: "invalid_request" }, 400);
      }
      const wait = clientWaitMs(client);
      if (wait) return reply({ error: "rate_limited" }, 429, Math.ceil(wait / 1_000));
    }

    const outcome = await options.service.getBlock({
      bin: params.bin, block: params.block, mode, client, signal: request.signal,
    });
    return outcome.kind === "error"
      ? reply({ error: outcome.error }, outcome.httpStatus)
      : reply(outcome.envelope, outcome.httpStatus, outcome.retryAfterSeconds);
  };
}
