import "server-only";

import { Pool } from "pg";
import { binId } from "../nyc-search.ts";
import { safePostgresErrorCode } from "./postgres-error-code.ts";
import { validatePostgresTransport } from "./postgres-tls.ts";

type Rating = {
  score: number;
  responseRange: "5-9" | "10-24" | "25-49" | "50-99" | "100+";
};

export type PublicBuildingFeedback = {
  overall: Rating | null;
  categories: (Rating | null)[];
  reviews: {
    text: string;
    publicationMonth: string | null;
    reportToken: string;
    response: { text: string; reportToken: string } | null;
  }[];
  hasNext: boolean;
};

let ratingPool: Pool | undefined;

export async function loadBuildingFeedback(bin: string, page: number): Promise<PublicBuildingFeedback | null> {
  if (binId(bin) !== bin) return null;
  try {
    if (!ratingPool) {
      const url = new URL(process.env.RENTTRUTH_RATING_DATABASE_URL ?? "");
      if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("Invalid rating database configuration");
      validatePostgresTransport(url);
      ratingPool = new Pool({
        connectionString: url.href, max: 3, connectionTimeoutMillis: 3000, statement_timeout: 5000, query_timeout: 5000,
      });
      ratingPool.on("error", error => {
        console.error("Unexpected idle rating PostgreSQL client error", { code: safePostgresErrorCode(error) });
      });
    }
    const result = await ratingPool.query<{ feedback: PublicBuildingFeedback | null }>(
      "SELECT rt_reviews.public_building_feedback($1,$2) AS feedback", [bin, page],
    );
    return result.rows[0].feedback;
  } catch (error) {
    console.error("Building feedback unavailable", { code: safePostgresErrorCode(error) });
    return null;
  }
}
