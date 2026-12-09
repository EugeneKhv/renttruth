import "server-only";

import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { Permission } from "./auth-access";
import { readAccountSession } from "./auth-account";

export async function requireStaffSession(permission?: Permission) {
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session || session.policy.role === "user" || session.policy.method !== "totp" ||
      !session.policy.staffAlive || (permission && !session.policy.permissions.includes(permission))) {
    notFound();
  }
  return session;
}
