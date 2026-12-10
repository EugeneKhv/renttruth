export type SourceErrorKind =
  | "timeout" | "network" | "unavailable" | "rate_limited" | "schema" | "configuration"
  | "too_large" | "queue_full" | "circuit_open" | "budget" | "aborted";

// Carries no URL, query, token or response body, so it is safe to log.
export class SourceError extends Error {
  readonly kind: SourceErrorKind;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;

  constructor(kind: SourceErrorKind, details: { httpStatus?: number; retryAfterMs?: number | null } = {}) {
    super(`City data source error: ${kind}`);
    this.name = "SourceError";
    this.kind = kind;
    this.httpStatus = details.httpStatus ?? null;
    this.retryAfterMs = details.retryAfterMs ?? null;
  }
}
