const knownCodes = new Set([
  "DATABASE_URL_MISSING",
  "DATABASE_URL_INVALID",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export function safePostgresErrorCode(error: unknown) {
  if (typeof error === "object" && error !== null && "code" in error &&
      typeof error.code === "string" &&
      (knownCodes.has(error.code) || /^[0-9A-Z]{5}$/.test(error.code))) {
    return error.code;
  }
  return "UNKNOWN";
}
