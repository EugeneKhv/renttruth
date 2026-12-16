// The only place that performs outbound city data requests.
import { AsyncLocalStorage } from "node:async_hooks";
import { SourceError } from "./errors.ts";
import { CircuitBreaker, Limiter, SingleFlight, WindowBudget } from "./limits.ts";

const clientScope = new AsyncLocalStorage<string>();
/** Charges the external requests made inside `task` to `client`, so that no single visitor can spend the shared budget. */
export const runAsClient = <T>(client: string | undefined, task: () => T): T => client ? clientScope.run(client, task) : task();

export type GatewayOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  perSourceConcurrency?: number;
  totalConcurrency?: number;
  queueLimit?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  /** Longest Retry-After that is waited for inside the same request. */
  maxInlineRetryAfterMs?: number;
  breakerThreshold?: number;
  breakerOpenMs?: number;
  requestsPerMinute?: number;
  requestsPerDay?: number;
  /** Most requests one client may spend per minute out of requestsPerMinute (default 60: half of it). */
  clientRequestsPerMinute?: number;
  /** A client may always spend this many per minute; beyond it only while the shared budget has `clientReserve` left for others. */
  clientFairShare?: number;
  clientReserve?: number;
};

export type GetJsonOptions = {
  /** Identical requests made within this time share one answer. Held in memory only, for this long; never stored. */
  shareMs?: number;
};

export type JsonResponse = { body: unknown; lastModified: string | null };

const maxPauseMs = 15 * 60_000;

function retryAfterMs(header: string | null, now: number) {
  if (!header) return null;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1_000 : Date.parse(header) - now;
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, maxPauseMs) : null;
}

async function readLimited(response: Response, limit: number) {
  const declared = Number(response.headers.get("content-length"));
  if (declared > limit) {
    await response.body?.cancel();
    throw new SourceError("too_large");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new SourceError("too_large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new SourceError("aborted"));
    const cancel = () => {
      clearTimeout(timer);
      reject(new SourceError("aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export function createGateway(options: GatewayOptions = {}) {
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const maxBytes = options.maxResponseBytes ?? 1_000_000;
  const maxAttempts = options.maxAttempts ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 300;
  const maxInline = options.maxInlineRetryAfterMs ?? 2_000;
  // Measured: a request takes about 0.25 s and six run at once, so 64 waiting calls wait under 3 s, inside the 8 s deadline.
  const queueLimit = options.queueLimit ?? 64;
  const total = new Limiter(options.totalConcurrency ?? 8, queueLimit);
  const budgets = [
    new WindowBudget(options.requestsPerMinute ?? 120, 60_000, now),
    new WindowBudget(options.requestsPerDay ?? 20_000, 86_400_000, now),
  ];
  const minuteLimit = options.requestsPerMinute ?? 120;
  const clientLimit = options.clientRequestsPerMinute ?? Math.floor(minuteLimit / 2);
  const fairShare = options.clientFairShare ?? Math.floor(minuteLimit / 4);
  const reserve = options.clientReserve ?? Math.floor(minuteLimit / 3);
  const clientBudgets = new Map<string, WindowBudget>();
  const shared = new Map<string, { response: JsonResponse; expires: number }>();
  const running = new SingleFlight<JsonResponse>();
  const sources = new Map<string, { limiter: Limiter; breaker: CircuitBreaker }>();

  /** Fixed windows per client; the clients of the same network (every tab, every address of one IPv6 /64) share one. */
  function clientWait(client: string | undefined) {
    if (!client) return { budget: null, wait: 0 };
    let budget = clientBudgets.get(client);
    if (!budget) {
      if (clientBudgets.size >= 2_000) clientBudgets.delete(clientBudgets.keys().next().value!);
      clientBudgets.set(client, budget = new WindowBudget(clientLimit, 60_000, now));
    }
    const wait = budget.waitMs();
    if (wait > 0) return { budget, wait };
    // Past its fair share a client only takes what is left after the reserve kept for the others.
    if (budget.used() >= fairShare && budgets[0].remaining() <= reserve) return { budget, wait: Math.max(1_000, budgets[0].waitMs() || budget.untilReset()) };
    return { budget, wait: 0 };
  }

  function sourceState(id: string) {
    let state = sources.get(id);
    if (!state) {
      sources.set(id, state = {
        limiter: new Limiter(options.perSourceConcurrency ?? 6, queueLimit),
        breaker: new CircuitBreaker(options.breakerThreshold ?? 5, options.breakerOpenMs ?? 60_000, now),
      });
    }
    return state;
  }

  async function attempt(url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<JsonResponse> {
    const wait = Math.max(...budgets.map(budget => budget.waitMs()));
    if (wait > 0) throw new SourceError("budget", { retryAfterMs: wait });
    const mine = clientWait(clientScope.getStore());
    if (mine.wait > 0) throw new SourceError("budget", { retryAfterMs: mine.wait });
    budgets.forEach(budget => budget.consume());
    mine.budget?.consume();

    const response = await request(url, { headers, signal, redirect: "error", cache: "no-store" });
    if (!response.ok) {
      await response.body?.cancel();
      const details = {
        httpStatus: response.status,
        retryAfterMs: retryAfterMs(response.headers.get("retry-after"), now()),
      };
      if (response.status === 429) throw new SourceError("rate_limited", details);
      if (response.status >= 500) throw new SourceError("unavailable", details);
      // A rejected token is our fault; other 4xx mean the query no longer matches the source.
      if (response.status === 401 || response.status === 403) throw new SourceError("configuration", details);
      throw new SourceError("schema", details);
    }
    const text = await readLimited(response, maxBytes);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new SourceError("schema");
    }
    const modified = Date.parse(response.headers.get("x-soda2-truth-last-modified")
      ?? response.headers.get("last-modified") ?? "");
    return { body, lastModified: Number.isFinite(modified) ? new Date(modified).toISOString() : null };
  }

  return {
    /** Sizes of the in-memory tables, which are bounded (clients 2000, shared answers 200); for tests and monitoring. */
    stats: () => ({ clients: clientBudgets.size, shared: shared.size }),
    /**
     * GET a JSON document. The deadline covers queueing, retries and the body.
     * Aborting `signal` cancels queueing and retries, not a request in progress:
     * its answer still fills the cache.
     * `validate` runs inside the circuit breaker so schema drift trips it too.
     */
    async getJson<T>(
      sourceId: string,
      url: URL,
      headers: Record<string, string>,
      signal: AbortSignal,
      validate: (response: JsonResponse) => T,
      shareOptions: GetJsonOptions = {},
    ): Promise<T> {
      const shareMs = shareOptions.shareMs ?? 0;
      if (shareMs <= 0) return core(sourceId, url, headers, signal, validate);
      const key = `${sourceId} ${url.href}`;
      const kept = shared.get(key);
      if (kept && kept.expires > now()) return validate(kept.response);
      // Callers that ask while the request runs join it; it is cancelled only when every one of them has left.
      const response = await running.run(key, signal, flight =>
        core(sourceId, url, headers, flight, answer => { validate(answer); return answer; }));
      if (shared.size >= 200) for (const [other, value] of shared) if (value.expires <= now()) shared.delete(other);
      if (shared.size >= 200) shared.delete(shared.keys().next().value!);
      shared.set(key, { response, expires: now() + shareMs });
      return validate(response);
    },
  };

  async function core<T>(
      sourceId: string,
      url: URL,
      headers: Record<string, string>,
      signal: AbortSignal,
      validate: (response: JsonResponse) => T,
    ): Promise<T> {
      const { limiter, breaker } = sourceState(sourceId);
      const settle = breaker.enter();
      const deadline = AbortSignal.timeout(timeoutMs);
      const combined = AbortSignal.any([signal, deadline]);
      let started = false;
      try {
        const result = await limiter.run(combined, () => total.run(combined, async () => {
          for (let number = 1; ; number += 1) {
            try {
              started = true;
              return validate(await attempt(url, headers, deadline));
            } catch (error) {
              const failure = error instanceof SourceError ? error
                : new SourceError(combined.aborted ? "aborted" : "network");
              const pause = failure.retryAfterMs ?? retryDelayMs * (1 + Math.random());
              const retryable = failure.kind === "network" || failure.kind === "unavailable"
                || failure.kind === "rate_limited";
              if (!retryable || number >= maxAttempts || combined.aborted || pause > maxInline) throw failure;
              await delay(pause, combined);
            }
          }
        }));
        settle("success");
        return result;
      } catch (error) {
        let failure = error instanceof SourceError ? error : new SourceError("network");
        // A source that outlived the deadline timed out, whether or not the caller stayed.
        if (deadline.aborted && (started || !signal.aborted)) failure = new SourceError("timeout");
        const local = failure.kind === "queue_full" || failure.kind === "budget"
          || failure.kind === "aborted" || !started;
        const pause = failure.kind === "rate_limited" ? failure.retryAfterMs ?? 60_000
          : failure.kind === "unavailable" ? failure.retryAfterMs ?? 0 : 0;
        settle(local ? "neutral" : "failure", pause);
        throw failure;
      }
  }
}

export type Gateway = ReturnType<typeof createGateway>;
