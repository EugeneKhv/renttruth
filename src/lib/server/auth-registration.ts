import "server-only";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { buildingIntentHref, type BuildingIntent } from "../building-intent.ts";
import { sendAuthMail } from "./auth-mail.ts";
import { getAuthPostgresPool } from "./auth-postgres.ts";

function key(stage: "email" | "password", token: string) {
  return `registration:${stage}:${createHash("sha256").update(token).digest("hex")}`;
}

export async function sendRegistrationLink(email: string, origin: string, intent?: BuildingIntent) {
  const token = randomBytes(32).toString("base64url");
  const result = await getAuthPostgresPool().query(`
    INSERT INTO rt_auth.verification (id, identifier, value, "expiresAt")
    SELECT $1, $2, $3, now() + interval '1 hour'
    WHERE NOT EXISTS (SELECT FROM rt_auth."user" WHERE email = $3 AND "emailVerified")
  `, [randomUUID(), key("email", token), email]);
  if (!result.rowCount) return;
  const url = new URL(buildingIntentHref("/verify-email", intent), origin);
  url.hash = new URLSearchParams({ token }).toString();
  await sendAuthMail({ kind: "verification", email, url: url.href });
}

export async function confirmRegistration(token: string) {
  const setupToken = randomBytes(32).toString("base64url");
  const result = await getAuthPostgresPool().query(`
    UPDATE rt_auth.verification
    SET identifier = $2, "expiresAt" = least("expiresAt", now() + interval '15 minutes')
    WHERE identifier = $1 AND "expiresAt" > now()
      AND NOT EXISTS (SELECT FROM rt_auth."user" WHERE email = value AND "emailVerified")
  `, [key("email", token), key("password", setupToken)]);
  return result.rowCount ? setupToken : null;
}

export async function finishRegistration(token: string, password: string) {
  const pool = getAuthPostgresPool();
  const identifier = key("password", token);
  if (!(await pool.query('SELECT 1 FROM rt_auth.verification WHERE identifier = $1 AND "expiresAt" > now()', [identifier])).rowCount) {
    return false;
  }
  const hash = await hashPassword(password);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const { rows: [proof] } = await client.query<{ value: string }>(`
      DELETE FROM rt_auth.verification WHERE identifier = $1 AND "expiresAt" > now() RETURNING value
    `, [identifier]);
    if (!proof) {
      await client.query("COMMIT");
      return false;
    }
    const { rows: [user] } = await client.query<{ id: string }>(`
      INSERT INTO rt_auth."user" AS u (id, name, email, "emailVerified") VALUES ($1, '', $2, true)
      ON CONFLICT (email) DO UPDATE SET "emailVerified" = true, "updatedAt" = now()
      WHERE NOT u."emailVerified"
      RETURNING id
    `, [randomUUID(), proof.value]);
    if (user) {
      await client.query('DELETE FROM rt_auth.account WHERE "userId" = $1 AND "providerId" = \'credential\'', [user.id]);
      await client.query('DELETE FROM rt_auth.session WHERE "userId" = $1', [user.id]);
      await client.query("DELETE FROM rt_auth.verification WHERE value = $1 OR (value = $2 AND identifier LIKE 'registration:%')",
        [user.id, proof.value]);
      await client.query(`
        INSERT INTO rt_auth.account (id, "accountId", "providerId", "userId", password, "updatedAt")
        VALUES ($1, $2, 'credential', $2, $3, now())
      `, [randomUUID(), user.id, hash]);
    }
    await client.query("COMMIT");
    return Boolean(user);
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
