import "server-only";

import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { APIError } from "better-auth/api";
import { buildingIntentHref, readBuildingIntent } from "../building-intent.ts";
import {
  accountDetails, accountOperations, browserName, opaqueAccountKey, readAccountSession,
  recordSessionActivity, withAccountMutation,
} from "./auth-account.ts";
import { authEnvironment, getAuth } from "./auth.ts";
import { completeFactor, endFactorSessions, signInPolicy } from "./auth-access.ts";
import { MailDeliveryError, requireAuthMailTransport } from "./auth-mail.ts";
import { createWorkLimiter } from "./background-work.ts";
import { purposeDigest } from "./auth-keys.ts";
import {
  admitFactor, admitMail, admitMailAddress, admitSignInAttempt, admitSignInPool, authNetworkKey,
} from "./auth-quota.ts";
import { getAuthPostgresPool } from "./auth-postgres.ts";
import { confirmRegistration, finishRegistration, sendRegistrationLink } from "./auth-registration.ts";

const maxBodyBytes = 4096;
const accountWindowMs = 5 * 60 * 1000;
const responseFloorMs = 750;
const allowedOperations = new Set([
  "register", "resend-verification", "verify-email", "set-registration-password",
  "sign-in", "sign-out", "session-status", "forgot-password", "reset-password",
  "sign-in-totp", "sign-in-backup",
  ...accountOperations,
]);
const neutralVerification = "If this address can receive a verification email, check your inbox.";
const neutralRecovery = "If this address can receive a password reset email, check your inbox.";
const invalidCredentials = "The email or password is incorrect.";

function reply(status: number, message: string, retryAfter?: number, signedIn?: boolean, account?: unknown,
  extra?: Record<string, unknown>) {
  return Response.json({
    message,
    ...(signedIn === undefined ? {} : { signedIn }),
    ...(account === undefined ? {} : { account }),
    ...extra,
  }, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      ...(retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) }),
    },
  });
}

function withCookies(response: Response, authResponse: Response) {
  for (const cookie of authResponse.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
  return response;
}

function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 15 && value.length <= 128;
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let raw = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBodyBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      raw += decoder.decode(value, { stream: true });
    }
    const parsed: unknown = JSON.parse(raw + decoder.decode());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function takeQuota(key: string, max: number, windowMs: number) {
  const result = await getAuthPostgresPool().query<{ allowed: boolean }>(
    `WITH window_time AS (
       SELECT floor(extract(epoch FROM clock_timestamp()) * 1000 / $3::bigint)::bigint * $3::bigint AS start
     ), consumed AS (
       INSERT INTO rt_auth."rateLimit" (id, key, count, "lastRequest")
       SELECT gen_random_uuid()::text, $1, 1, start FROM window_time
       ON CONFLICT (key) DO UPDATE
       SET count = CASE WHEN "rateLimit"."lastRequest" < EXCLUDED."lastRequest"
                        THEN 1 ELSE "rateLimit".count + 1 END,
           "lastRequest" = greatest("rateLimit"."lastRequest", EXCLUDED."lastRequest")
       WHERE "rateLimit"."lastRequest" < EXCLUDED."lastRequest" OR "rateLimit".count < $2
       RETURNING 1
     )
     SELECT EXISTS (SELECT FROM consumed) AS allowed`,
    [key, max, windowMs],
  );
  return result.rows[0].allowed;
}

async function handleSession(operation: string, cookie: string) {
  if (!cookie) return reply(200, "Signed out.", undefined, false);
  const headers = new Headers({ cookie });
  if (operation === "sign-out") {
    const auth = getAuth();
    const current = await readAccountSession(headers);
    const signOut = async () => {
      const result = await auth.api.signOut({ headers, asResponse: true });
      if (!result.ok) throw new Error("Sign out failed");
      // Better Auth can clear the cookie even if deleting the stored session failed.
      if (await auth.api.getSession({ headers, query: { disableRefresh: true } })) {
        throw new Error("Session revocation failed");
      }
      return withCookies(reply(200, "Signed out.", undefined, false), result);
    };
    return current ? withAccountMutation(current.user.email, signOut) : signOut();
  }
  const current = await readAccountSession(headers);
  const auth = getAuth();
  const result = await auth.api.getSession({
    headers, asResponse: true, query: { disableRefresh: current?.policy.role !== "user" },
  });
  if (!result.ok) throw new Error("Session lookup failed");
  const session = await result.json();
  const signedIn = Boolean(current && session?.session?.id === current.session.id);
  if (!signedIn && session?.session) {
    return withCookies(reply(200, "Signed out.", undefined, false), await auth.api.signOut({ headers, asResponse: true }));
  }
  if (signedIn) await recordSessionActivity(session.session.id);
  return withCookies(reply(200, signedIn ? "Signed in." : "Signed out.", undefined, signedIn), result);
}

function validCode(code: unknown): code is string {
  return typeof code === "string" && /^\d{6}$/.test(code);
}

async function deleteAccount(body: Record<string, unknown>, headers: Headers, ownerKey: string,
  session: NonNullable<Awaited<ReturnType<typeof readAccountSession>>>) {
  const { confirmation, password, code } = body;
  if (confirmation !== "DELETE" || !validPassword(password) ||
      (session.policy.factorEnabled ? !validCode(code) : code !== undefined)) {
    return reply(400, "Confirm the deletion and enter your current credentials.");
  }
  const auth = getAuth();
  const passwordResult = await auth.api.verifyPassword({ headers, body: { password }, asResponse: true });
  if (!passwordResult.ok) return reply(passwordResult.status >= 500 ? 503 : 403, "Identity confirmation failed.");
  if (session.policy.factorEnabled && validCode(code)) {
    const factor = await auth.api.verifyTOTP({ headers, body: { code, trustDevice: false }, asResponse: true });
    if (!factor.ok) return reply(factor.status >= 500 ? 503 : 403, "Identity confirmation failed.");
  }

  const result = await getAuthPostgresPool().query<{ erased: boolean }>(
    "SELECT rt_access.erase_account($1, $2) AS erased", [session.session.id, ownerKey],
  );
  if (!result.rows[0].erased) return reply(401, "Please sign in to continue.", undefined, false);

  const response = reply(200, "Your account has been deleted.", undefined, false);
  const clear = await auth.api.signOut({ headers, asResponse: true }).catch(() => null);
  return clear?.ok ? withCookies(response, clear) : response;
}

async function accountSecurity(
  operation: string, body: Record<string, unknown>, headers: Headers,
  session: NonNullable<Awaited<ReturnType<typeof readAccountSession>>>,
  policyReadStartedAt: number,
) {
  const auth = getAuth();
  const { password, code } = body;
  const staff = session.policy.role !== "user";
  const assignmentReauth = operation === "staff-assignment-reauth";
  if (operation === "staff-reauth" || operation === "staff-security-events" || assignmentReauth) {
    const permission = assignmentReauth ? "residency.assign" : "security.audit.read";
    if (!staff || !session.policy.permissions.includes(permission)) return reply(403, "Permission denied.");
    if (operation === "staff-security-events") {
      const remaining = () => Math.floor(session.policy.auditRemainingMs - (performance.now() - policyReadStartedAt));
      const reauthRequired = () => reply(403, "Confirm your identity again to continue.", undefined, true, undefined,
        { reauthRequired: true });
      if (remaining() <= 0) return reauthRequired();
      const events = await getAuthPostgresPool().query("SELECT occurred_at, action, actor_source FROM rt_access.recent_events()");
      const remainingMs = remaining();
      if (remainingMs <= 0) return reauthRequired();
      return reply(200, "Recent security events.", undefined, true, undefined, { events: events.rows, remainingMs });
    }
    if (!validPassword(password) || !validCode(code)) return reply(400, "Enter your password and authenticator code.");
    const passwordCheck = await auth.api.verifyPassword({ headers, body: { password }, asResponse: true });
    if (!passwordCheck.ok) return reply(passwordCheck.status >= 500 ? 503 : 403, "Identity confirmation failed.");
    const factor = await auth.api.verifyTOTP({ headers, body: { code, trustDevice: false }, asResponse: true });
    if (!factor.ok) return reply(factor.status >= 500 ? 503 : 403, "Identity confirmation failed.");
    const record = assignmentReauth ? "SELECT rt_access.record_assignment_reauth($1) AS recorded"
      : "SELECT rt_access.record_reauth($1) AS recorded";
    const updated = await getAuthPostgresPool().query(record, [session.session.id]);
    return updated.rows[0].recorded ? reply(200, "Identity confirmed.") : reply(403, "Identity confirmation failed.");
  }
  if (staff) return reply(403, "Contact an operator for help with staff authentication.");
  if (operation === "totp-setup") {
    if (!validPassword(password) || session.policy.factorEnabled) return reply(400, "Unable to start setup.");
    const setup = await auth.api.enableTwoFactor({ headers, body: { password, method: "totp" }, asResponse: true });
    if (!setup.ok) return reply(setup.status >= 500 ? 503 : 400, "Unable to start setup.");
    const details = await setup.json();
    await auth.api.revokeOtherSessions({ headers });
    await getAuthPostgresPool().query("SELECT rt_access.record_setup($1)", [session.user.id]);
    return reply(200, "Save your recovery codes before confirming.", undefined, true, undefined, {
      totp: { uri: details.totpURI, backupCodes: details.backupCodes },
    });
  }
  const enabling = operation === "totp-enable";
  if (!validCode(code) || enabling === session.policy.factorEnabled ||
      (!enabling && !validPassword(password))) return reply(400, "Unable to verify the authenticator code.");
  const factor = await auth.api.verifyTOTP({ headers, body: { code, trustDevice: false }, asResponse: true });
  if (!factor.ok) return reply(factor.status >= 500 ? 503 : 400, "Unable to verify the authenticator code.");
  if (!enabling && validPassword(password)) {
    const result = await auth.api.disableTwoFactor({ headers, body: { password }, asResponse: true });
    if (!result.ok) return reply(result.status >= 500 ? 503 : 400, "Unable to turn off two-factor authentication.");
  }
  await endFactorSessions(session.user.id);
  const clear = await auth.api.signOut({ headers, asResponse: true });
  return withCookies(reply(200, "Two-factor settings updated. Sign in again.", undefined, false), clear);
}

async function handleAccount(operation: string, body: Record<string, unknown>, request: Request, secret: string) {
  const headers = new Headers({
    cookie: request.headers.get("cookie") ?? "",
    "user-agent": browserName(request.headers.get("user-agent")),
  });
  const current = await readAccountSession(headers);
  if (!current) return reply(401, "Please sign in to continue.", undefined, false);
  const erasing = operation === "delete-account";
  const passwordChange = operation === "change-password";
  const read = operation === "account-details";
  const security = operation.startsWith("totp-") || operation.startsWith("staff-");
  const securityRead = operation === "staff-security-events";
  const quota = erasing ? "erase" : passwordChange ? "password" : read || securityRead ? "read" : security ? "factor" : "revoke";
  const ownerKey = opaqueAccountKey(secret, "account-quota", current.user.id);
  if (!await takeQuota(`account:private:${quota}:${ownerKey}`, erasing || passwordChange || (security && !securityRead) ? 5
    : read || securityRead ? 60 : 20, accountWindowMs)) {
    return reply(429, "Too many requests. Try again in a few minutes.", 300);
  }
  const inputCount = erasing ? (current.policy.factorEnabled ? 3 : 2) : passwordChange ? 3
    : ["staff-reauth", "staff-assignment-reauth", "totp-disable"].includes(operation) ? 2
    : ["end-session", "totp-setup", "totp-enable"].includes(operation) ? 1 : 0;
  if (Object.keys(body).length !== inputCount) {
    return reply(400, "Check the information and try again.");
  }
  if (read) return reply(200, "Account details.", undefined, true, await accountDetails(current, headers, secret));

  return withAccountMutation(erasing ? null : current.user.email, async () => {
    // Another request might have revoked this cookie while it waited for the lock.
    const policyReadStartedAt = performance.now();
    const session = await readAccountSession(headers);
    if (!session) return reply(401, "Please sign in to continue.", undefined, false);
    if (erasing) return deleteAccount(body, headers, ownerKey, session);
    if (security) return accountSecurity(operation, body, headers, session, policyReadStartedAt);
    const auth = getAuth();
    if (passwordChange) {
      const { currentPassword, password, passwordConfirmation } = body;
      if (!validPassword(currentPassword) || !validPassword(password) || password !== passwordConfirmation) {
        return reply(400, "Enter your current password and matching new passwords of 15 to 128 characters.");
      }
      const result = await auth.api.changePassword({
        headers, asResponse: true,
        body: { currentPassword, newPassword: password, revokeOtherSessions: true },
      });
      if (result.status >= 500) throw new Error("Password change failed");
      if (!result.ok) return reply(400, "The current password is incorrect or the password could not be changed.");
      if (session.policy.factorEnabled) {
        await endFactorSessions(session.user.id);
        return withCookies(reply(200, "Password changed. Sign in again.", undefined, false),
          await auth.api.signOut({ headers, asResponse: true }));
      }
      return withCookies(reply(200, "Password changed. Other sessions were signed out.", undefined, true), result);
    }
    if (operation === "end-session") {
      if (typeof body.handle !== "string" || !/^[a-f0-9]{64}$/.test(body.handle)) {
        return reply(404, "This session is no longer available.");
      }
      const sessions = await auth.api.listSessions({ headers });
      const target = sessions.find(candidate => candidate.userId === session.user.id &&
        opaqueAccountKey(secret, "session-action", candidate.id) === body.handle);
      if (!target) return reply(404, "This session is no longer available.");
      const result = await auth.api.revokeSession({ headers, body: { token: target.token }, asResponse: true });
      if (!result.ok || !(await result.json()).status) throw new Error("Session revocation failed");
      return withCookies(reply(200, "Session ended.", undefined, target.id !== session.session.id), result);
    }
    if (operation === "end-other-sessions") {
      await auth.api.revokeOtherSessions({ headers });
      return reply(200, "Other sessions were signed out.", undefined, true);
    }
    const result = await auth.api.revokeSessions({ headers, asResponse: true });
    if (!result.ok || !(await result.json()).status) throw new Error("Session revocation failed");
    return withCookies(reply(200, "Signed out on all devices.", undefined, false), result);
  });
}

async function handleToken(operation: string, body: Record<string, unknown>) {
  const reset = operation === "reset-password";
  const settingPassword = operation === "set-registration-password";
  const invalid = "This link is invalid or expired. Request a new email.";
  const token = body.token;
  if (Object.keys(body).length !== (reset || settingPassword ? 3 : 1) || typeof token !== "string" ||
      !(reset ? /^[\w.-]{16,2048}$/ : /^[\w-]{43}$/).test(token)) return reply(400, invalid);
  const password = body.password;
  if ((reset || settingPassword) && (!validPassword(password) || password !== body.passwordConfirmation)) {
    return reply(400, "Use 15 to 128 characters and make sure both passwords match.");
  }
  const quota = reset ? "account:reset" : settingPassword ? "registration:password" : "registration:verify";
  if (!await takeQuota(quota, reset || settingPassword ? 60 : 120, 60_000)) {
    return reply(429, "Too many requests. Try again shortly.", 60);
  }
  try {
    if (reset && validPassword(password)) {
      await withAccountMutation(null, () =>
        getAuth().api.resetPassword({ body: { token, newPassword: password } }),
      );
      return reply(200, "Your password has been reset. Sign in with your new password.");
    }
    if (settingPassword && validPassword(password)) {
      const created = await withAccountMutation(null, () => finishRegistration(token, password));
      return created ? reply(200, "Your account is ready. Sign in with your new password.") : reply(400, invalid);
    }
    const setupToken = await withAccountMutation(null, () => confirmRegistration(token));
    return setupToken ? reply(200, "Your email is verified. Choose a password.", undefined, undefined, undefined,
      { setupToken }) : reply(400, invalid);
  } catch (error) {
    if (!(error instanceof APIError) || error.statusCode >= 500) throw error;
    return reply(400, invalid);
  }
}

async function handleSignIn(email: string, password: unknown, addressKey: string, userAgent: string | null, network: string | null) {
  if (!validPassword(password)) return reply(401, invalidCredentials);
  if (!await admitSignInAttempt(takeQuota, { network, account: addressKey })) {
    return reply(429, "Too many requests. Try again in a few minutes.", 300);
  }
  const start = performance.now();
  try {
    return await withAccountMutation(email, async () => {
      const policy = await signInPolicy(email);
      // The shared pool depends on what the account is (staff have their own); an unknown address is anonymous.
      if (!await admitSignInPool(takeQuota, policy.staff)) return reply(429, "Too many requests. Try again in a few minutes.", 300);
      if (!policy.allowed) return reply(401, invalidCredentials);
      const result = await getAuth().api.signInEmail({
        body: { email, password }, asResponse: true,
        headers: new Headers({ "user-agent": browserName(userAgent) }),
      });
      if (result.status >= 500) throw new Error("Sign in failed");
      const session = result.ok ? await result.json() : null;
      if (session?.twoFactorRedirect) {
        return withCookies(reply(202, "Enter your authenticator code.", undefined, false, undefined,
          { secondFactorRequired: true, backupAllowed: policy.backupAllowed }), result);
      }
      if (!session?.token || session?.user?.emailVerified !== true) return reply(401, invalidCredentials);
      return withCookies(reply(200, "Signed in.", undefined, true), result);
    });
  } finally {
    await setTimeout(Math.max(0, responseFloorMs - (performance.now() - start)));
  }
}

async function handleChallenge(operation: string, body: Record<string, unknown>, request: Request, secret: string, secure: boolean) {
  const backup = operation === "sign-in-backup";
  const code = body.code;
  const failure = "The code is invalid or expired. Try again or sign in again.";
  if (Object.keys(body).length !== 1 || (backup ? typeof code !== "string" || !/^[a-z0-9-]{6,32}$/i.test(code) : !validCode(code))) {
    return reply(400, failure);
  }
  const name = `${secure ? "__Secure-" : ""}better-auth.two_factor=`;
  const entries = (request.headers.get("cookie") ?? "").split(";").map(value => value.trim())
    .filter(value => value.startsWith(name));
  if (entries.length !== 1 || entries[0].length > 512) return reply(401, failure);
  const key = opaqueAccountKey(secret, "factor-challenge", entries[0]);
  if (!await admitFactor(takeQuota, { network: authNetworkKey(request.headers, secret), challenge: key })) {
    return reply(429, "Too many attempts. Sign in again.", 300);
  }
  const headers = new Headers({ cookie: entries[0], "user-agent": browserName(request.headers.get("user-agent")) });
  // The challenge identity is intentionally opaque outside Better Auth.
  return withAccountMutation(null, async () => {
    const auth = getAuth();
    const input = { headers, asResponse: true as const, body: { code: String(code), trustDevice: false } };
    const result = backup ? await auth.api.verifyBackupCode(input) : await auth.api.verifyTOTP(input);
    if (result.status >= 500) throw new Error("Factor verification failed");
    if (!result.ok) return reply(401, failure);
    const session = await result.json();
    if (typeof session?.token !== "string" || !await completeFactor(session.token, backup ? "backup" : "totp")) {
      return reply(401, failure);
    }
    return withCookies(reply(200, "Signed in.", undefined, true), result);
  });
}

/** Deliveries in progress, including those that outlive their response. */
export const mailWork = createWorkLimiter(24);

export async function handleAuthRequest(request: Request, operation: string) {
  if (request.method !== "POST" || !allowedOperations.has(operation)) {
    return reply(404, "Not found.");
  }

  try {
    const { origin, secret, secureCookies } = authEnvironment();
    const fetchSite = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== origin || (fetchSite && fetchSite !== "same-origin")) {
      return reply(403, "This request could not be accepted.");
    }
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reply(415, "Send the request as JSON.");
    }

    const body = await readBody(request);
    if (!body) return reply(400, "Check the information and try again.");
    if (operation === "sign-in-totp" || operation === "sign-in-backup") {
      return await handleChallenge(operation, body, request, secret, secureCookies);
    }
    if (accountOperations.has(operation)) return await handleAccount(operation, body, request, secret);

    if (operation === "session-status" || operation === "sign-out") {
      if (Object.keys(body).length) return reply(400, "Check the information and try again.");
      return await handleSession(operation, request.headers.get("cookie") ?? "");
    }
    if (operation === "verify-email" || operation === "set-registration-password" || operation === "reset-password") {
      return await handleToken(operation, body);
    }

    const signingIn = operation === "sign-in";
    const recovering = operation === "forgot-password";
    const intent = signingIn ? undefined : readBuildingIntent(body);
    if (Object.keys(body).length !== (signingIn || intent ? 2 : 1) || typeof body.email !== "string") {
      return reply(400, "Check the information and try again.");
    }
    const email = body.email.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return reply(400, "Enter a valid email address.");
    }
    const password = body.password;
    const addressKey = purposeDigest(secret, "address-email", email);
    const network = authNetworkKey(request.headers, secret);
    if (signingIn) return await handleSignIn(email, password, addressKey, request.headers.get("user-agent"), network);

    requireAuthMailTransport();
    // The network comes from X-Real-IP, which nginx overwrites. If a caller could spoof it, the per-address limit
    // and the shared pool below still hold; they do not depend on the header.
    if (!await admitMail(takeQuota, recovering ? "recover" : "register", network)) {
      return reply(429, "Too many requests. Try again in a few minutes.", 300);
    }

    const start = performance.now();
    try {
      // The answer must not depend on whether a message was sent: an existing account sends nothing, a new one waits
      // for the SMTP server. Delivery therefore runs against the response floor; a slow delivery finishes in the background.
      const admitted = await admitMailAddress(takeQuota, recovering ? "recover" : "register", addressKey);
      const delivery = admitted
        ? mailWork.tryRun(() => withAccountMutation(email, async () => {
          if (recovering) {
            await getAuth().api.requestPasswordReset({
              body: { email, redirectTo: origin + buildingIntentHref("/reset-password", intent) },
            });
          } else {
            await sendRegistrationLink(email, origin, intent);
          }
        }))
        : Promise.resolve();
      // Every slot is busy (a slow mail server): the answer is the same for every address, so it reveals nothing.
      if (!delivery) return reply(429, "Too many requests. Try again in a few minutes.", 300);
      const settled = delivery.then(() => undefined, (failure: unknown) => ({ failure }));
      const outcome = await Promise.race([settled, setTimeout(Math.max(0, responseFloorMs - (performance.now() - start))).then(() => "late" as const)]);
      if (outcome === "late") {
        void settled.then(late => { if (late) console.error("Authentication mail work failed after the response"); });
      } else if (outcome) {
        throw outcome.failure;
      }
    } catch (error) {
      // A concurrent sign-up can win the unique constraint after both
      // requests looked up the same address.
      // A failed delivery looks the same as a sent message, so the answer cannot reveal whether an account exists.
      if (error instanceof MailDeliveryError || (error as { cause?: unknown } | null)?.cause instanceof MailDeliveryError) {
        return reply(202, recovering ? neutralRecovery : neutralVerification);
      }
      if (!(error instanceof APIError) || error.statusCode >= 500) throw error;
      if (error.statusCode === 400) return reply(400, "Check the information and try again.");
    } finally {
      await setTimeout(Math.max(0, responseFloorMs - (performance.now() - start)));
    }
    return reply(202, recovering ? neutralRecovery : neutralVerification);
  } catch (error) {
    if (operation === "delete-account" && typeof error === "object" && error && "code" in error && error.code === "RT001") {
      return reply(409, "The last active administrator cannot delete their account. Assign another administrator first.");
    }
    if (error instanceof APIError && error.statusCode === 401) {
      return reply(401, "Please sign in to continue.", undefined, false);
    }
    return reply(503, "This service is temporarily unavailable. Try again later.");
  }
}
