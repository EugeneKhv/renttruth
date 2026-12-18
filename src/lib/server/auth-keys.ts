// One key per purpose, derived from BETTER_AUTH_SECRET with HKDF, so that a value computed for one purpose
// (for example a rate-limit key) can never be reused as, or confused with, another. Better Auth itself uses the
// secret directly for its own cookies and encrypted fields; everything RentInside derives goes through here.
import { createHmac, hkdfSync } from "node:crypto";

const cache = new Map<string, Buffer>();

export function purposeKey(secret: string, purpose: string) {
  const id = purpose + "\0" + createHmac("sha256", "renttruth-key-cache").update(secret).digest("hex");
  let key = cache.get(id);
  if (!key) {
    key = Buffer.from(hkdfSync("sha256", secret, "renttruth-auth-v1", "purpose:" + purpose, 32));
    if (cache.size > 64) cache.clear();
    cache.set(id, key);
  }
  return key;
}

export function purposeDigest(secret: string, purpose: string, value: string) {
  return createHmac("sha256", purposeKey(secret, purpose)).update(value).digest("hex");
}
