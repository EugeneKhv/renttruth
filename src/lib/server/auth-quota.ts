// Admission rules for the unauthenticated authentication endpoints. They take the counter as a parameter, so the
// rules are the same in production (PostgreSQL counters) and in tests (memory).
//
// Design: what protects the service from one client is a limit per network (IPv6 by /64) and a limit per account
// and network; the shared pools are only a backstop. A single network can therefore never spend a shared pool,
// and staff accounts have a pool of their own that no anonymous request is charged to. Users behind one NAT
// share their network's limit, which is why those limits are sized for a household or an office, not for one person.
// Failures that depend on the account (the per-address mail limit) stay silent so that accounts cannot be enumerated.
import { clientNetwork } from "./client-address.ts";
import { purposeDigest } from "./auth-keys.ts";

export type Take = (key: string, max: number, windowMs: number) => Promise<boolean>;

export const authWindowMs = 5 * 60 * 1000;
export const authLimits = {
  signInPerNetwork: 60,
  signInPerAccountAndNetwork: 6,
  signInPerAccount: 30,
  signInAnonymousPool: 3_000,
  signInStaffPool: 1_000,
  mailPerNetwork: 12,
  mailPoolRegistration: 150,
  mailPoolRecovery: 150,
  mailPerAddress: 3,
  factorPerNetworkPerMinute: 30,
  factorPoolPerMinute: 600,
  factorPerChallenge: 8,
} as const;

/** Opaque key of the client's network from the header our nginx overwrites; null when the header is absent. */
export function authNetworkKey(headers: Headers, secret: string) {
  const raw = headers.get("x-real-ip")?.trim().slice(0, 64);
  return raw ? purposeDigest(secret, "network", clientNetwork(raw)).slice(0, 22) : null;
}

/** Cheap checks done before any account lookup. */
export async function admitSignInAttempt(take: Take, ids: { network: string | null; account: string }) {
  if (ids.network && !await take(`account:sign-in:net:${ids.network}`, authLimits.signInPerNetwork, authWindowMs)) return false;
  if (ids.network &&
      !await take(`account:sign-in:${ids.account}:${ids.network}`, authLimits.signInPerAccountAndNetwork, authWindowMs)) return false;
  // Without a network (no proxy header) the account limit alone applies, at the old strictness.
  return take(`account:sign-in:${ids.account}`, ids.network ? authLimits.signInPerAccount : authLimits.signInPerAccountAndNetwork, authWindowMs);
}

/** The shared pool is chosen by what the account is, after the lookup; staff are never charged to the anonymous pool. */
export function admitSignInPool(take: Take, staff: boolean) {
  return staff
    ? take("account:sign-in:pool:staff", authLimits.signInStaffPool, authWindowMs)
    : take("account:sign-in:pool:anonymous", authLimits.signInAnonymousPool, authWindowMs);
}

export async function admitMail(take: Take, kind: "register" | "recover", network: string | null) {
  if (network && !await take(`${kind === "recover" ? "account:forgot-net" : "registration:net"}:${network}`,
    authLimits.mailPerNetwork, authWindowMs)) return false;
  return take(kind === "recover" ? "account:forgot-password" : "registration:email-delivery",
    kind === "recover" ? authLimits.mailPoolRecovery : authLimits.mailPoolRegistration, authWindowMs);
}

export function admitMailAddress(take: Take, kind: "register" | "recover", address: string) {
  return take(`${kind === "recover" ? "account:forgot-email" : "registration:email"}:${address}`, authLimits.mailPerAddress, authWindowMs);
}

export async function admitFactor(take: Take, ids: { network: string | null; challenge: string }) {
  if (ids.network && !await take(`account:factor:net:${ids.network}`, authLimits.factorPerNetworkPerMinute, 60_000)) return false;
  if (!await take("account:factor-budget", authLimits.factorPoolPerMinute, 60_000)) return false;
  return take(`account:factor:${ids.challenge}`, authLimits.factorPerChallenge, authWindowMs);
}
