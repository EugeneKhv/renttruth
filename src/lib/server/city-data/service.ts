import { binId } from "../../nyc-search.ts";
import type { CityCache } from "./cache.ts";
import type {
  AdapterResult, BlockDefinition, BlockEnvelope, BuildingContext, CoverageReason, UnavailableReason,
} from "./contract.ts";
import { SourceError } from "./errors.ts";
import { runAsClient } from "./gateway.ts";
import { ClientSlots, CrawlGuard, Limiter, SingleFlight, within, type CrawlLimits } from "./limits.ts";

type Stored = Extract<AdapterResult, { kind: "data" }> & { retrievedAt: string };

export type BlockOutcome =
  | { kind: "envelope"; httpStatus: number; envelope: BlockEnvelope; retryAfterSeconds?: number }
  | { kind: "error"; httpStatus: number; error: "invalid_bin" | "not_found" | "catalog_unavailable" };

export type BlockServiceOptions = {
  blocks: ReadonlyMap<string, BlockDefinition>;
  loadContext(bin: string): Promise<BuildingContext | null>;
  cache: CityCache;
  /** False disables reading and writing cached copies of a source. */
  cacheAllowed(sourceId: string, basis?: string): boolean;
  now?: () => number;
  crawl?: Partial<CrawlLimits>;
  /** Loads one client may have running at once (default 3); the page itself asks for at most two. */
  clientConcurrency?: number;
  /** Pause before the same subject is requested again after a failure. */
  failurePauseMs?: number;
  /** Longest a caller waits: catalog, cache, queue, retries and source together. */
  operationTimeoutMs?: number;
  log?: (event: string, details: Record<string, unknown>) => void;
};

export function createBlockService(options: BlockServiceOptions) {
  const now = options.now ?? Date.now;
  const flights = new SingleFlight<Stored | Extract<AdapterResult, { kind: "not_applicable" }>>();
  const guard = new CrawlGuard({
    windowMs: 10 * 60_000, buildingsPerClient: 30, buildingsTotal: 200, maxClients: 2_000,
    ...options.crawl,
  }, now);
  const clientSlots = new ClientSlots(options.clientConcurrency ?? 3);
  const failures = new Map<string, { until: number; error: SourceError }>();
  const failurePauseMs = options.failurePauseMs ?? 10_000;
  const operationTimeoutMs = options.operationTimeoutMs ?? 10_000;
  // Leaves part of the shared catalog pool to pages and search.
  const contextLimiter = new Limiter(3, 32);
  // Several blocks of one building are loaded together: they share one catalog read while it is running.
  const contexts = new SingleFlight<BuildingContext | null>();

  function envelope(
    block: BlockDefinition,
    bin: string,
    stored: Stored | null,
    state: { stale?: boolean; reason?: CoverageReason; status?: "unavailable" | "not_applicable" },
  ): BlockEnvelope {
    const base = { bin, block: block.id, version: block.version, scope: block.scope, source: block.source };
    if (!stored) {
      return {
        ...base,
        status: state.status ?? "unavailable",
        sourceUpdatedAt: null,
        retrievedAt: null,
        coverage: {
          state: state.status === "not_applicable" ? "none" : "unknown",
          reason: state.reason ?? null, from: null, to: null, recordCount: null,
        },
        data: null,
      };
    }
    return {
      ...base,
      status: state.stale ? "stale" : !stored.complete ? "partial" : stored.recordCount === 0 ? "empty" : "ok",
      sourceUpdatedAt: stored.sourceUpdatedAt,
      retrievedAt: stored.retrievedAt,
      coverage: {
        state: stored.complete ? "complete" : "partial",
        reason: state.stale ? "expired" : stored.complete ? null : "truncated",
        from: stored.from, to: stored.to, recordCount: stored.recordCount,
      },
      data: stored.data,
    };
  }

  async function readCache(key: string) {
    const entry = await options.cache.get(key);
    if (!entry || entry.staleUntil <= now()) return null;
    try {
      return { stored: JSON.parse(entry.payload) as Stored, fresh: entry.freshUntil > now() };
    } catch {
      return null;
    }
  }

  function fetchAndStore(block: BlockDefinition, building: BuildingContext, key: string, signal: AbortSignal) {
    return flights.run(key, signal, async shared => {
      const cacheable = options.cacheAllowed(block.source.id, block.cacheBasis);
      // Another flight may have filled the cache while this caller was waiting.
      const current = cacheable ? await readCache(key) : null;
      if (current?.fresh) return current.stored;

      const failed = failures.get(key);
      if (failed && failed.until > now()) throw failed.error;
      try {
        const result = await block.adapter.load(building, shared);
        failures.delete(key);
        if (result.kind === "not_applicable") return result;
        const stored: Stored = { ...result, retrievedAt: new Date(now()).toISOString() };
        if (cacheable) {
          await options.cache.set(key, block.source.id, {
            payload: JSON.stringify(stored),
            freshUntil: now() + block.freshMs,
            staleUntil: now() + block.staleMs,
          });
        }
        return stored;
      } catch (error) {
        const failure = error instanceof SourceError ? error : new SourceError("schema");
        if (failure.kind !== "aborted") {
          if (failures.size >= 1_000) failures.clear();
          failures.set(key, { until: now() + failurePauseMs, error: failure });
          options.log?.("City data source failure", {
            source: block.source.id, block: block.id, kind: failure.kind, httpStatus: failure.httpStatus,
          });
        }
        throw failure;
      }
    });
  }

  return {
    /**
     * mode "cached" never performs an external request (server HTML, crawlers).
     * mode "load" may fetch or refresh on an explicit user request.
     */
    async getBlock(request: {
      bin: unknown;
      block: string;
      mode: "cached" | "load";
      client?: string;
      signal?: AbortSignal;
    }): Promise<BlockOutcome> {
      const bin = binId(request.bin);
      if (!bin || typeof request.bin !== "string") return { kind: "error", httpStatus: 400, error: "invalid_bin" };
      const block = options.blocks.get(request.block);
      if (!block) return { kind: "error", httpStatus: 404, error: "not_found" };

      const deadline = AbortSignal.timeout(operationTimeoutMs);
      const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;

      // Checked before the cache so that unpublishing a building takes effect at once.
      let building: BuildingContext | null;
      try {
        building = await contexts.run(`context:${bin}`, signal,
          shared => contextLimiter.run(shared, () => options.loadContext(bin)));
      } catch {
        return { kind: "error", httpStatus: 503, error: "catalog_unavailable" };
      }
      if (!building) return { kind: "error", httpStatus: 404, error: "not_found" };

      const respond = (value: BlockEnvelope, httpStatus = 200, retryAfterSeconds?: number): BlockOutcome =>
        ({ kind: "envelope", httpStatus, envelope: value, retryAfterSeconds });

      const subject = block.adapter.subjectKey(building);
      if (subject === null) {
        return respond(envelope(block, bin, null, { status: "not_applicable", reason: "no_identifier" }));
      }

      const key = `v1:${block.id}:${block.version}:${subject}`;
      const cached = options.cacheAllowed(block.source.id, block.cacheBasis)
        ? await within(readCache(key), signal).catch(() => null) : null;
      if (cached?.fresh) return respond(envelope(block, bin, cached.stored, {}));
      if (request.mode === "cached") {
        return respond(cached ? envelope(block, bin, cached.stored, { stale: true })
          : envelope(block, bin, null, { reason: "not_loaded" }));
      }

      const fallback = (reason: UnavailableReason, httpStatus: number, waitMs: number | null): BlockOutcome => {
        const retry = waitMs ? Math.max(1, Math.ceil(waitMs / 1_000)) : undefined;
        return cached ? respond(envelope(block, bin, cached.stored, { stale: true }))
          : respond(envelope(block, bin, null, { reason }), httpStatus, retry);
      };

      const wait = guard.admit(request.client ?? "unknown", bin);
      if (wait > 0) return fallback("limited", 429, wait);

      // A client already at its share is asked to retry, so it cannot take the shared queue.
      // Callers that name no client (internal use) are not capped.
      const holder = request.client;
      if (holder && !clientSlots.acquire(holder)) return fallback("busy", 503, 2_000);
      try {
        // The requests of this load are charged to the client that started it; callers that join a running load pay nothing.
        const result = await runAsClient(holder, () => fetchAndStore(block, building, key, signal));
        if ("kind" in result && result.kind === "not_applicable") {
          return respond(envelope(block, bin, null, { status: "not_applicable", reason: result.reason }));
        }
        return respond(envelope(block, bin, result as Stored, {}));
      } catch (error) {
        const failure = error instanceof SourceError ? error : new SourceError("schema");
        if (failure.kind === "budget") return fallback("limited", 429, failure.retryAfterMs);
        if (failure.kind === "queue_full") return fallback("busy", 503, 2_000);
        return fallback("source_error", 503, failure.retryAfterMs);
      } finally {
        if (holder) clientSlots.release(holder);
      }
    },
  };
}

export type BlockService = ReturnType<typeof createBlockService>;
