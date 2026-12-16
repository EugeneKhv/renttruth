// Per-client admission for the public search endpoints: a small number of shared slots must not be held by one
// client, and one client's request rate is bounded. Clients are networks (IPv6 by /64); a request without a
// network key (no proxy header) is only subject to the shared slots.
export function createClientGate(options: {
  slots: number; perClientSlots: number; perMinute: number; now?: () => number; maxClients?: number;
}) {
  const now = options.now ?? Date.now;
  const maxClients = options.maxClients ?? 2_000;
  let active = 0;
  const clients = new Map<string, { active: number; windowStart: number; used: number }>();

  return {
    stats: () => ({ active, clients: clients.size }),
    /** Returns a release function, or the reason and a Retry-After in seconds. */
    enter(client: string | null): { ok: true; release: () => void } | { ok: false; reason: "busy" | "client_busy" | "rate_limited"; retryAfter: number } {
      if (active >= options.slots) return { ok: false, reason: "busy", retryAfter: 2 };
      let entry: { active: number; windowStart: number; used: number } | undefined;
      if (client !== null) {
        entry = clients.get(client);
        if (!entry) {
          if (clients.size >= maxClients) {
            for (const [key, value] of clients) { if (value.active === 0) { clients.delete(key); break; } }
            if (clients.size >= maxClients) return { ok: false, reason: "busy", retryAfter: 2 };
          }
          clients.set(client, entry = { active: 0, windowStart: now(), used: 0 });
        }
        if (now() - entry.windowStart >= 60_000) { entry.windowStart = now(); entry.used = 0; }
        if (entry.used >= options.perMinute) {
          return { ok: false, reason: "rate_limited", retryAfter: Math.max(1, Math.ceil((entry.windowStart + 60_000 - now()) / 1000)) };
        }
        if (entry.active >= options.perClientSlots) return { ok: false, reason: "client_busy", retryAfter: 1 };
        entry.used += 1;
        entry.active += 1;
      }
      active += 1;
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          active -= 1;
          if (entry) entry.active -= 1;
        },
      };
    },
  };
}
