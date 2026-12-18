import "server-only";

import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { twoFactor } from "better-auth/plugins";
import { PostgresDialect } from "kysely";
import type { Pool } from "pg";
import { buildingIntentHref, readBuildingIntent } from "../building-intent.ts";
import { requireAuthMailTransport, sendAuthMail } from "./auth-mail.ts";
import { authSchema, getAuthPostgresPool } from "./auth-postgres.ts";

const mailRequestPaths = new Set([
  "/sign-up/email",
  "/send-verification-email",
  "/request-password-reset",
]);

export function authEnvironment() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.trim() !== secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters");
  }

  const production = process.env.NODE_ENV === "production";
  const baseURL = URL.parse(process.env.BETTER_AUTH_URL ?? "");
  const local = baseURL && ["localhost", "127.0.0.1", "[::1]"].includes(baseURL.hostname);
  if (!baseURL || baseURL.href !== baseURL.origin + "/" ||
      (baseURL.protocol !== "https:" && !(baseURL.protocol === "http:" && local && !production))) {
    throw new Error("BETTER_AUTH_URL must be a canonical HTTPS origin (HTTP loopback is allowed outside production)");
  }
  return { secret, origin: baseURL.origin, secureCookies: baseURL.protocol === "https:" };
}

export function authOptions(pool: Pool, environment = authEnvironment()) {
  function deliverLink(kind: "verification" | "password-reset", path: string, email: string, token: string) {
    const link = new URL(path, environment.origin);
    link.hash = new URLSearchParams({ token }).toString();
    return sendAuthMail({ kind, email, url: link.href });
  }

  return {
    appName: "RentInside",
    secret: environment.secret,
    baseURL: environment.origin,
    trustedOrigins: [environment.origin],
    database: {
      type: "postgres" as const,
      dialect: new PostgresDialect({ pool }),
      schemaName: authSchema,
      transaction: true,
    },
    advanced: { useSecureCookies: environment.secureCookies, disableOriginCheck: false },
    telemetry: { enabled: false },
    logger: { disabled: true },
    user: { deleteUser: { enabled: false } },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 15,
      maxPasswordLength: 128,
      autoSignIn: false,
      requireEmailVerification: true,
      resetPasswordTokenExpiresIn: 30 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: ({ user, token, url }: { user: { email: string }; token: string; url: string }) => {
        const callback = URL.parse(new URL(url).searchParams.get("callbackURL") ?? "");
        const intent = callback?.origin === environment.origin && callback.pathname === "/reset-password"
          ? readBuildingIntent(Object.fromEntries(callback.searchParams)) : undefined;
        return deliverLink("password-reset", buildingIntentHref("/reset-password", intent), user.email, token);
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: 60 * 60,
      sendVerificationEmail: ({ user, token }: { user: { email: string }; token: string }) =>
        deliverLink("verification", "/verify-email", user.email, token),
    },
    session: {
      expiresIn: 7 * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
      freshAge: 0,
      cookieCache: { enabled: false },
      additionalFields: {
        lastSeenAt: { type: "date" as const, required: false, input: false },
      },
    },
    rateLimit: { enabled: true, storage: "database" as const },
    hooks: {
      before: createAuthMiddleware(async context => {
        if (context.path === "/verify-email") {
          throw new APIError("NOT_FOUND", { message: "Use RentInside email confirmation" });
        }
        if (mailRequestPaths.has(context.path)) {
          try {
            requireAuthMailTransport();
          } catch {
            throw new APIError("SERVICE_UNAVAILABLE", { message: "Authentication email transport is unavailable" });
          }
        }
        if (context.path === "/two-factor/verify-backup-code") {
          const name = context.context.createAuthCookie("two_factor").name;
          const value = await context.getSignedCookie(name, context.context.secret);
          const challenge = value && await context.context.internalAdapter.findVerificationValue(value);
          if (!challenge) throw new APIError("UNAUTHORIZED", { message: "Verification failed" });
          const result = await pool.query(`
            SELECT 1 FROM rt_access.principals p JOIN rt_auth."twoFactor" f ON f."userId" = p.user_id
            WHERE p.user_id = $1 AND p.role = 'user' AND p.status = 'active'
              AND f."backupCodes" <> 'revoked-after-restore'
          `, [challenge.value]);
          if (!result.rowCount) throw new APIError("UNAUTHORIZED", { message: "Verification failed" });
        }
      }),
    },
    plugins: [twoFactor({ issuer: "RentInside", twoFactorCookieMaxAge: 300 })],
  };
}

function createAuth() {
  const environment = authEnvironment();
  return betterAuth(authOptions(getAuthPostgresPool(), environment));
}

let auth: ReturnType<typeof createAuth> | undefined;

export function getAuth() {
  return auth ??= createAuth();
}
