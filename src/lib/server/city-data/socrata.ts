import type { AdapterResult, BlockAdapter, BuildingContext } from "./contract.ts";
import { SourceError } from "./errors.ts";
import type { Gateway } from "./gateway.ts";

export type SocrataHost = "data.cityofnewyork.us" | "data.ny.gov" | "health.data.ny.gov";

export type SocrataQuery = {
  select: string;
  where: string;
  order?: string;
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

export function createSocrataAdapter<Item, Data>(
  definition: SocrataDefinition<Item, Data>,
  dependencies: { gateway: Gateway; appToken?: string },
): BlockAdapter<Data> {
  if (!/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(definition.dataset)) throw new Error("Invalid Socrata dataset id");
  return {
    subjectKey: definition.subjectKey,
    async load(building, signal): Promise<AdapterResult<Data>> {
      const subject = definition.subjectKey(building);
      if (subject === null) return { kind: "not_applicable", reason: "no_identifier" };

      const query = definition.query(subject);
      const url = new URL(`https://${definition.host}/resource/${definition.dataset}.json`);
      url.searchParams.set("$select", query.select);
      url.searchParams.set("$where", query.where);
      url.searchParams.set("$order", query.order ?? ":id");
      url.searchParams.set("$limit", String(definition.maxRows + 1));

      const headers: Record<string, string> = { Accept: "application/json" };
      if (dependencies.appToken) headers["X-App-Token"] = dependencies.appToken;

      return dependencies.gateway.getJson(definition.sourceId, url, headers, signal, ({ body, lastModified }) => {
        if (!Array.isArray(body)) throw new SourceError("schema");
        const items = body.slice(0, definition.maxRows).map(value => definition.parseRow(row(value), subject));
        return {
          kind: "data",
          data: definition.summarize(items),
          recordCount: items.length,
          complete: body.length <= definition.maxRows,
          sourceUpdatedAt: lastModified,
          from: null,
          to: null,
        };
      });
    },
  };
}
