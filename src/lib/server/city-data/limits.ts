// In-process limiters. They assume a single application process and reset on restart.
import { SourceError } from "./errors.ts";

type Clock = () => number;

/** Bounded concurrency with a bounded, abortable FIFO queue. */
export class Limiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly concurrency: number;
  private readonly queueLimit: number;

  constructor(concurrency: number, queueLimit: number) {
    this.concurrency = concurrency;
    this.queueLimit = queueLimit;
  }

  async run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    await this.acquire(signal);
    try {
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next) next(); // the slot is handed over, `active` stays the same
      else this.active -= 1;
    }
  }

  private acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new SourceError("aborted"));
    if (this.active < this.concurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.queue.length >= this.queueLimit) return Promise.reject(new SourceError("queue_full"));
    return new Promise((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        this.queue.splice(this.queue.indexOf(start), 1);
        reject(new SourceError("aborted"));
      };
      this.queue.push(start);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
}

/** Opens after consecutive failures; lets a single probe through after the pause. */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly now: Clock;

  constructor(threshold: number, openMs: number, now: Clock) {
    this.threshold = threshold;
    this.openMs = openMs;
    this.now = now;
  }

  /** Returns a settle callback; every admitted request must call it once. */
  enter(): (outcome: "success" | "failure" | "neutral", pauseMs?: number) => void {
    const tripped = this.openUntil > 0;
    if (tripped && (this.now() < this.openUntil || this.probing)) {
      throw new SourceError("circuit_open", { retryAfterMs: Math.max(1_000, this.openUntil - this.now()) });
    }
    if (tripped) this.probing = true;
    return (outcome, pauseMs) => {
      if (tripped) this.probing = false;
      if (outcome === "success") {
        this.failures = 0;
        this.openUntil = 0;
        return;
      }
      if (pauseMs) this.openUntil = Math.max(this.openUntil, this.now() + pauseMs);
      if (outcome !== "failure") return;
      this.failures += 1;
      if (tripped || this.failures >= this.threshold) {
        this.openUntil = Math.max(this.openUntil, this.now() + this.openMs);
      }
    };
  }
}

/** Fixed-window counter. */
export class WindowBudget {
  private spent = 0;
  private windowStart = 0;
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: Clock;

  constructor(limit: number, windowMs: number, now: Clock) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }

  /** Milliseconds to wait, or 0 when one unit is available. Does not consume. */
  waitMs() {
    if (this.now() - this.windowStart >= this.windowMs) {
      this.windowStart = this.now();
      this.spent = 0;
    }
    return this.spent < this.limit ? 0 : this.windowStart + this.windowMs - this.now();
  }

  consume() {
    this.spent += 1;
  }

  /** Units spent in the current window (call waitMs first to roll the window). */
  used() {
    return this.spent;
  }

  remaining() {
    this.waitMs();
    return Math.max(0, this.limit - this.spent);
  }

  untilReset() {
    return Math.max(0, this.windowStart + this.windowMs - this.now());
  }
}

export type CrawlLimits = {
  windowMs: number;
  buildingsPerClient: number;
  buildingsTotal: number;
  maxClients: number;
};

/**
 * Limits how many different buildings may trigger external requests per window,
 * per client and in total. Repeating an already admitted building is free.
 */
export class CrawlGuard {
  private windowStart = 0;
  private total = new Set<string>();
  private clients = new Map<string, Set<string>>();
  private readonly limits: CrawlLimits;
  private readonly now: Clock;

  constructor(limits: CrawlLimits, now: Clock) {
    this.limits = limits;
    this.now = now;
  }

  /** Milliseconds to wait, or 0 when admitted. */
  admit(client: string, bin: string): number {
    if (this.now() - this.windowStart >= this.limits.windowMs) {
      this.windowStart = this.now();
      this.total.clear();
      this.clients.clear();
    }
    const wait = this.windowStart + this.limits.windowMs - this.now();
    let seen = this.clients.get(client);
    if (!seen) {
      if (this.clients.size >= this.limits.maxClients) return wait;
      this.clients.set(client, seen = new Set());
    }
    if (!seen.has(bin) && seen.size >= this.limits.buildingsPerClient) return wait;
    if (!this.total.has(bin) && this.total.size >= this.limits.buildingsTotal) return wait;
    seen.add(bin);
    this.total.add(bin);
    return 0;
  }
}

/** Stops waiting on abort; the underlying operation keeps its own limits. */
export function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const giveUp = () => reject(new SourceError("aborted"));
    if (signal.aborted) giveUp();
    else signal.addEventListener("abort", giveUp, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", giveUp));
  });
}

/**
 * Shares one running task between identical callers. When every caller has given
 * up the task is told so, but stays joinable until it settles: abandoning and
 * repeating a request must not start another one.
 */
export class SingleFlight<T> {
  private readonly flights = new Map<string, { promise: Promise<T>; controller: AbortController; waiters: number }>();

  run(key: string, signal: AbortSignal | undefined, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (signal?.aborted) return Promise.reject(new SourceError("aborted"));
    let flight = this.flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const created = { controller, waiters: 0, promise: undefined as unknown as Promise<T> };
      created.promise = Promise.resolve().then(() => task(controller.signal)).finally(() => {
        if (this.flights.get(key) === created) this.flights.delete(key);
      });
      created.promise.catch(() => {}); // each waiter handles the rejection itself
      this.flights.set(key, flight = created);
    }
    const shared = flight;
    shared.waiters += 1;
    if (!signal) return shared.promise;
    return new Promise((resolve, reject) => {
      const giveUp = () => {
        shared.waiters -= 1;
        if (shared.waiters === 0) shared.controller.abort();
        reject(new SourceError("aborted"));
      };
      signal.addEventListener("abort", giveUp, { once: true });
      shared.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", giveUp));
    });
  }
}

/**
 * Limits how many loads one client has running at once, so that a visitor who opens every
 * section cannot fill the shared queue. Slots are released when the load ends, however it ends.
 */
export class ClientSlots {
  private readonly active = new Map<string, number>();
  private readonly perClient: number;
  private readonly maxClients: number;

  constructor(perClient: number, maxClients = 2_000) {
    this.perClient = perClient;
    this.maxClients = maxClients;
  }

  acquire(client: string): boolean {
    const used = this.active.get(client) ?? 0;
    if (used >= this.perClient) return false;
    // Unlimited growth is impossible: at most as many keys as loads in flight.
    if (used === 0 && this.active.size >= this.maxClients) return false;
    this.active.set(client, used + 1);
    return true;
  }

  release(client: string) {
    const used = (this.active.get(client) ?? 1) - 1;
    if (used <= 0) this.active.delete(client);
    else this.active.set(client, used);
  }
}
