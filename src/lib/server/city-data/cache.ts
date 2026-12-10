// Two levels: a small in-memory LRU and an optional PostgreSQL store.
// The cache is disposable: every failure degrades to "not cached".
import { safePostgresErrorCode } from "../postgres-error-code.ts";

export const maxEntryBytes = 262_144;

export type CacheEntry = { payload: string; freshUntil: number; staleUntil: number };

export interface CacheStore {
  get(key: string): Promise<CacheEntry | null>;
  set(key: string, sourceId: string, entry: CacheEntry): Promise<void>;
  maintain(): Promise<void>;
}

export class MemoryCache {
  private readonly entries = new Map<string, CacheEntry & { bytes: number }>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(maxEntries = 500, maxBytes = 32 * 1_048_576) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get size() {
    return { entries: this.entries.size, bytes: this.bytes };
  }

  get(key: string, now: number): CacheEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.delete(key);
    if (entry.staleUntil <= now) return null;
    this.entries.set(key, entry); // most recently used goes last
    this.bytes += entry.bytes;
    return entry;
  }

  set(key: string, entry: CacheEntry) {
    this.delete(key);
    const bytes = Buffer.byteLength(entry.payload);
    if (bytes > maxEntryBytes || bytes > this.maxBytes) return;
    this.entries.set(key, { ...entry, bytes });
    this.bytes += bytes;
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.delete(oldest);
    }
  }

  delete(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }
}

type Query = (sql: string, parameters: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

/**
 * `maintenanceQuery` needs a longer statement timeout: measuring a large cache
 * reads the whole table, and a cancelled maintenance run removes nothing.
 */
export function createPostgresCacheStore(query: Query, maintenanceQuery: Query = query): CacheStore {
  return {
    async get(key) {
      const { rows } = await query("SELECT payload,fresh_until,stale_until FROM rt_city_cache.fetch($1)", [key]);
      const found = rows[0];
      return found ? {
        payload: String(found.payload),
        freshUntil: new Date(found.fresh_until as Date).getTime(),
        staleUntil: new Date(found.stale_until as Date).getTime(),
      } : null;
    },
    async set(key, sourceId, entry) {
      await query("SELECT rt_city_cache.store($1,$2,$3,$4,$5)",
        [key, sourceId, entry.payload, new Date(entry.freshUntil), new Date(entry.staleUntil)]);
    },
    async maintain() {
      await maintenanceQuery("SELECT * FROM rt_city_cache.maintain()", []);
    },
  };
}

export function createCache(options: {
  store?: CacheStore;
  memory?: MemoryCache;
  now?: () => number;
  maintenanceIntervalMs?: number;
  log?: (event: string, details: Record<string, unknown>) => void;
} = {}) {
  const now = options.now ?? Date.now;
  const memory = options.memory ?? new MemoryCache();
  const interval = options.maintenanceIntervalMs ?? 10 * 60_000;
  let storePausedUntil = 0;
  let maintainedAt = 0;

  async function withStore<T>(operation: (store: CacheStore) => Promise<T>): Promise<T | null> {
    if (!options.store || now() < storePausedUntil) return null;
    try {
      return await operation(options.store);
    } catch (error) {
      storePausedUntil = now() + 30_000;
      options.log?.("City cache store failure", { code: safePostgresErrorCode(error) });
      return null;
    }
  }

  return {
    async get(key: string): Promise<CacheEntry | null> {
      const local = memory.get(key, now());
      if (local && local.freshUntil > now()) return local;
      // Memory is missing or expired: the store may hold a newer copy.
      const stored = await withStore(store => store.get(key));
      if (!stored || stored.staleUntil <= now() || (local && local.freshUntil >= stored.freshUntil)) return local;
      memory.set(key, stored);
      return stored;
    },
    async set(key: string, sourceId: string, entry: CacheEntry) {
      if (Buffer.byteLength(entry.payload) > maxEntryBytes) return;
      memory.set(key, entry);
      await withStore(store => store.set(key, sourceId, entry));
      if (now() - maintainedAt >= interval) {
        maintainedAt = now();
        void withStore(store => store.maintain()); // never delays the response
      }
    },
  };
}

export type CityCache = ReturnType<typeof createCache>;
