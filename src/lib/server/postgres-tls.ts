export function validatePostgresTransport(url: URL) {
  if (process.env.NODE_ENV !== "production") return;
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  const modes = url.searchParams.getAll("sslmode");
  // Reject connection options that can replace the parsed host or TLS policy.
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname ||
      [...url.searchParams.keys()].some(key => key !== "sslmode") ||
      modes.length > 1 || (!loopback && (modes[0] !== "verify-full" ||
        process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0"))) {
    throw new Error("Production PostgreSQL requires loopback or sslmode=verify-full");
  }
}
