import type { AdapterResult, BlockAdapter, BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";

export type SocrataHost = "data.cityofnewyork.us" | "data.ny.gov" | "health.data.ny.gov";

/**
 * One App Token per portal. A token is sent only to the portal it belongs to: a portal answers an unknown token with
 * 403 "Invalid app_token", so a token must never travel to another host. A portal without a token works without one.
 */
export type SocrataTokens = Partial<Record<SocrataHost, string>>;

export type SocrataQuery = {
  select: string;
  where: string;
  group?: string;
  /** Null for an aggregate without groups: Socrata rejects ordering those. */
  order?: string | null;
};

export type SocrataDefinition<Item, Data> = {
  sourceId: string;
  host: SocrataHost;
  dataset: string;
  /** Most rows ever accepted; one more is requested to detect truncation. */
  maxRows: number;
  subjectKey(building: BuildingContext): string | null;
  /** Built only from validated catalog values, never from client input. */
  query(subject: string): SocrataQuery;
  /** Returns allow-listed fields only. Anything else never reaches the cache. */
  parseRow(row: Record<string, unknown>, subject: string): Item;
  summarize(items: Item[]): Data;
  urlRows?: number;
  shareMs?: number;
};

export function row(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SourceError("schema");
  return value as Record<string, unknown>;
}

/** Socrata omits null columns, so a missing field is a null value. */
export function optionalText(value: unknown, maxLength = 120): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > maxLength) throw new SourceError("schema");
  return value;
}

export function optionalCount(value: unknown): number | null {
  const text = optionalText(value, 10);
  if (text === null) return null;
  if (!/^\d+$/.test(text)) throw new SourceError("schema");
  return Number(text);
}

/**
 * One bounded SoQL request through the gateway. One row more than `maxRows` is
 * asked for, so that a truncated answer is never taken for a complete one.
 */
export function querySocrata<Item>(
  request: {
    sourceId: string;
    host: SocrataHost;
    dataset: string;
    maxRows: number;
    query: SocrataQuery;
    parseRow(row: Record<string, unknown>): Item;
    /**
     * Several blocks need the same rows of one dataset. They ask for the same URL (`urlRows`: the most any of them
     * accepts) and the gateway shares one answer between them for `shareMs`; each block still slices to its own
     * `maxRows` and judges completeness by it, so no block sees more or less than when it asked alone.
     */
    urlRows?: number;
    shareMs?: number;
  },
  dependencies: { gateway: Gateway; appTokens?: SocrataTokens },
  signal: AbortSignal,
): Promise<{ items: Item[]; complete: boolean; sourceUpdatedAt: string | null }> {
  const { query, maxRows } = request;
  if (!/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(request.dataset)) throw new Error("Invalid Socrata dataset id");
  const url = new URL(`https://${request.host}/resource/${request.dataset}.json`);
  url.searchParams.set("$select", query.select);
  url.searchParams.set("$where", query.where);
  if (query.group) url.searchParams.set("$group", query.group);
  const order = query.order === undefined ? query.group ?? ":id" : query.order;
  if (order !== null) url.searchParams.set("$order", order);
  url.searchParams.set("$limit", String(Math.max(maxRows, request.urlRows ?? 0) + 1));

  const headers: Record<string, string> = { Accept: "application/json" };
  const token = dependencies.appTokens?.[request.host];
  if (token && url.hostname === request.host) headers["X-App-Token"] = token;

  return dependencies.gateway.getJson(request.sourceId, url, headers, signal, ({ body, lastModified }) => {
    if (!Array.isArray(body)) throw new SourceError("schema");
    return {
      items: body.slice(0, maxRows).map(value => request.parseRow(row(value))),
      complete: body.length <= maxRows,
      sourceUpdatedAt: lastModified,
    };
  }, request.shareMs ? { shareMs: request.shareMs } : {});
}

export function createSocrataAdapter<Item, Data>(
  definition: SocrataDefinition<Item, Data>,
  dependencies: { gateway: Gateway; appTokens?: SocrataTokens },
): BlockAdapter<Data> {
  if (!/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(definition.dataset)) throw new Error("Invalid Socrata dataset id");
  return {
    subjectKey: definition.subjectKey,
    async load(building, signal): Promise<AdapterResult<Data>> {
      const subject = definition.subjectKey(building);
      if (subject === null) return { kind: "not_applicable", reason: "no_identifier" };

      const { items, complete, sourceUpdatedAt } = await querySocrata({
        ...definition,
        query: definition.query(subject),
        parseRow: value => definition.parseRow(value, subject),
      }, dependencies, signal);
      return {
        kind: "data",
        data: definition.summarize(items),
        recordCount: items.length,
        complete,
        sourceUpdatedAt,
        from: null,
        to: null,
      };
    },
  };
}
