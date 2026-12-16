// The only place that performs outbound city data requests.
import { SourceError } from "./errors.ts";
import { CircuitBreaker, Limiter, WindowBudget } from "./limits.ts";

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
  const sources = new Map<string, { limiter: Limiter; breaker: CircuitBreaker }>();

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
    budgets.forEach(budget => budget.consume());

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
    },
  };
}

export type Gateway = ReturnType<typeof createGateway>;
