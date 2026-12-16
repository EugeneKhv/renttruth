// The network a client belongs to, as seen through the proxy header that our nginx overwrites (X-Real-IP).
// IPv6 clients are grouped by /64, because one subscriber normally controls a whole /64 and can rotate inside it.
// Users behind one NAT share a network on purpose: their limits are per network, so limits must leave room for them.
import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";

export function clientNetwork(ip: string) {
  const text = ip.split("%")[0].toLowerCase();
  if (!isIPv6(text)) return ip;
  // An IPv4 address that arrives in IPv6 form is the IPv4 client, not a member of one giant IPv6 network.
  const mapped = /^(?:0{0,4}:){0,5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text) ?? /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (mapped) return mapped[1];
  // Another dotted tail (for example 64:ff9b::192.0.2.1) stands for the last two groups.
  const plain = text.replace(/(\d{1,3}\.){3}\d{1,3}$/, "0:0");
  const [head, tail] = plain.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":") + "::/64";
}

/** Short opaque key of the client's network, or null when the proxy header is absent (no per-network limit is possible). */
export function clientKeyOrNull(request: Request, secretLabel = "") {
  const raw = request.headers.get("x-real-ip")?.trim().slice(0, 64);
  if (!raw) return null;
  return createHash("sha256").update(secretLabel + clientNetwork(raw)).digest("base64url").slice(0, 22);
}
