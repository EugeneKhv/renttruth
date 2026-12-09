import "server-only";

import { createHmac } from "node:crypto";
import { accountPolicy } from "./auth-access.ts";
import { getAuth } from "./auth.ts";
import { getAuthLockPool, getAuthPostgresPool } from "./auth-postgres.ts";

export const accountOperations = new Set([
  "account-details", "end-session", "end-other-sessions", "end-all-sessions", "change-password",
  "totp-setup", "totp-enable", "totp-disable", "staff-reauth", "staff-security-events",
  "staff-assignment-reauth",
  "delete-account",
]);

const browsers = [
  ["Edge", /Edg(?:A|iOS)?\//i],
  ["Opera", /(?:OPR|Opera)\//i],
  ["Samsung Internet", /SamsungBrowser\//i],
  ["Firefox", /(?:Firefox|FxiOS)\//i],
  ["Chrome", /(?:Chrome|Chromium|CriOS)\//i],
  ["Safari", /Safari\//i],
] as const;

export function browserName(userAgent?: string | null) {
  if (!userAgent || userAgent === "Unknown browser") return "Unknown browser";
  return browsers.find(([label, pattern]) => userAgent === label || pattern.test(userAgent.slice(0, 512)))?.[0] ?? "Other browser";
}

export async function readAccountSession(headers: Pick<Headers, "get">) {
  if (!headers.get("cookie")) return null;
  const session = await getAuth().api.getSession({
    headers: new Headers({ cookie: headers.get("cookie") ?? "" }),
    query: { disableRefresh: true },
  });
  if (!session?.user.emailVerified) return null;
  const policy = await accountPolicy(session.user.id, session.session.id);
  if (!policy?.active ||
      (policy.factorEnabled && !policy.method) ||
      (policy.role !== "user" && (!policy.factorEnabled || policy.method !== "totp" || !policy.staffAlive))) {
    return null;
  }
  return { ...session, policy };
}

export async function recordSessionActivity(sessionId: string) {
  await getAuthPostgresPool().query(`
    UPDATE rt_auth.session SET "lastSeenAt" = now()
    WHERE id = $1 AND "expiresAt" > now()
      AND COALESCE("lastSeenAt", "createdAt") < now() - interval '5 minutes'
  `, [sessionId]);
}

export function opaqueAccountKey(secret: string, purpose: string, value: string) {
  return createHmac("sha256", secret).update(purpose + ":" + value).digest("hex");
}

type AccountSession = NonNullable<Awaited<ReturnType<typeof readAccountSession>>>;

export async function accountDetails(current: AccountSession, headers: Headers, secret: string) {
  await recordSessionActivity(current.session.id);
  const sessions = await getAuth().api.listSessions({ headers });
  return {
    email: current.user.email,
    emailVerified: current.user.emailVerified,
    createdAt: new Date(current.user.createdAt).toISOString(),
    role: current.policy.role,
    twoFactorEnabled: current.policy.factorEnabled,
    sessions: sessions.map(session => ({
      handle: opaqueAccountKey(secret, "session-action", session.id),
      current: session.id === current.session.id,
      browser: browserName(session.userAgent),
      lastActivity: new Date(session.lastSeenAt ?? session.updatedAt).toISOString(),
    })).sort((left, right) => Number(right.current) - Number(left.current) ||
      right.lastActivity.localeCompare(left.lastActivity)),
  };
}

export async function withAccountMutation<T>(email: string | null, action: () => Promise<T>): Promise<T> {
  const client = await getAuthLockPool().connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    // Opaque token operations and account erasure share a write barrier
    // with email-scoped operations and operator changes.
    if (email === null) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('renttruth.auth.reset', 0))");
    } else {
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('renttruth.auth.reset', 0))");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('renttruth.auth.account:' || $1, 0))", [email]);
    }
    const result = await action();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    // A failed rollback destroys the connection instead of returning it twice.
    client.release(discard);
  }
}
