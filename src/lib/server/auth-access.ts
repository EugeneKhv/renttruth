import "server-only";

import { getAuthPostgresPool } from "./auth-postgres.ts";

export type Role = "user" | "moderator" | "admin";
export type Permission = "moderation.queue" | "accounts.manage" | "security.audit.read" | "residency.verify" | "residency.assign" |
  "staff.directory.read" | "system.health.read";

export async function accountPolicy(userId: string, sessionId: string) {
  const result = await getAuthPostgresPool().query<{
    role: Role;
    active: boolean;
    factorEnabled: boolean;
    staffAlive: boolean;
    method: "totp" | "backup" | null;
    auditRemainingMs: number;
    assignmentReauthenticated: boolean;
    permissions: Permission[];
  }>(`
    SELECT p.role, p.status = 'active' AS active,
      coalesce(u."twoFactorEnabled", false) AS "factorEnabled",
      s."createdAt" > now() - interval '8 hours' AS "staffAlive",
      a.method, CASE WHEN a.reauth_at IS NULL THEN 0 ELSE greatest(0, floor(extract(epoch FROM (
        least(a.reauth_at + interval '5 minutes', s."expiresAt", s."createdAt" + interval '8 hours') - now()
      )) * 1000))::integer END AS "auditRemainingMs",
      coalesce(a.assignment_reauth_at > now() - interval '5 minutes', false) AS "assignmentReauthenticated",
      ARRAY(
        SELECT permission FROM rt_access.role_permissions WHERE role = p.role
        UNION ALL
        SELECT permission FROM rt_access.residency_permissions
        WHERE user_id = p.user_id AND p.role IN ('moderator', 'admin') AND p.status = 'active'
      ) AS permissions
    FROM rt_access.principals p
    JOIN rt_auth."user" u ON u.id = p.user_id
    JOIN rt_auth.session s ON s."userId" = p.user_id AND s.id = $2 AND s."expiresAt" > now()
    LEFT JOIN rt_access.session_assurance a ON a.session_id = s.id
    WHERE p.user_id = $1
  `, [userId, sessionId]);
  return result.rows[0];
}

export async function signInPolicy(email: string) {
  const result = await getAuthPostgresPool().query<{ allowed: boolean; backupAllowed: boolean; staff: boolean }>(`
    SELECT p.status = 'active' AND (p.role = 'user' OR coalesce(u."twoFactorEnabled", false)) AS allowed,
      p.role = 'user' AND coalesce(f."backupCodes" <> 'revoked-after-restore', false) AS "backupAllowed",
      coalesce(p.role <> 'user', false) AS staff
    FROM rt_auth."user" u LEFT JOIN rt_access.principals p ON p.user_id = u.id
    LEFT JOIN rt_auth."twoFactor" f ON f."userId" = u.id WHERE u.email = $1
  `, [email]);
  return result.rows[0] ?? { allowed: true, backupAllowed: false, staff: false };
}

export async function completeFactor(token: string, method: "totp" | "backup") {
  const result = await getAuthPostgresPool().query<{ allowed: boolean }>(
    "SELECT rt_access.complete_factor($1, $2) AS allowed", [token, method],
  );
  if (!result.rows[0].allowed) await getAuthPostgresPool().query("DELETE FROM rt_auth.session WHERE token = $1", [token]);
  return result.rows[0].allowed;
}

export async function endFactorSessions(userId: string) {
  await getAuthPostgresPool().query('DELETE FROM rt_auth.session WHERE "userId" = $1', [userId]);
}
