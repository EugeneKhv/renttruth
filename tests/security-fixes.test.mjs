// Stage 8.4 security fixes: SMTP transport, authentication budgets, public search fairness, nginx configuration,
// key separation, scanner readiness, database access model. No external services; the SMTP server is local.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import tls from "node:tls";
import { purposeDigest, purposeKey } from "../src/lib/server/auth-keys.ts";
import {
  admitFactor, admitMail, admitMailAddress, admitSignInAttempt, admitSignInPool, authLimits, authNetworkKey,
} from "../src/lib/server/auth-quota.ts";
import { createClientGate } from "../src/lib/server/client-gate.ts";
import { boundedBody } from "../src/lib/server/request-body.ts";
import { MailDeliveryError, buildMessage, readSmtpConfig, sendSmtp } from "../src/lib/server/smtp-client.ts";

const serverModules = new Set(["auth-mail.ts", "evidence-processing.ts", "evidence-files.ts"].map(
  name => new URL(`../src/lib/server/${name}`, import.meta.url).href,
));
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only" && serverModules.has(context.parentURL)) {
      return { url: "data:text/javascript,export%20{}", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { createScannerProbe } = await import("../src/lib/server/evidence-processing.ts");
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// ---- SMTP transport ----------------------------------------------------------------------------------------------
const workdir = mkdtempSync(join(tmpdir(), "rt-smtp-"));
process.on("exit", () => rmSync(workdir, { recursive: true, force: true }));
function certificate(name, san) {
  const key = join(workdir, `${name}.key`);
  const cert = join(workdir, `${name}.pem`);
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert,
      "-days", "30", "-subj", "/CN=test", "-addext", `subjectAltName=${san}`], { stdio: "ignore" });
  } catch { return null; }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}
const good = certificate("good", "DNS:localhost,IP:127.0.0.1");
const wrong = certificate("wrong", "DNS:wrong.example");
const canTls = Boolean(good && wrong);

const password = "smtp-test-password-do-not-log";
function smtpServer({ pair = good, mode = "tls", capabilities, failAt, startTlsAdvertised = true } = {}) {
  const seen = { commands: [], message: "", auth: 0, connections: 0 };
  const handle = socket => {
    seen.connections += 1;
    let buffer = "";
    let data = null;
    const reply = text => socket.write(text + "\r\n");
    const onData = chunk => {
      buffer += chunk.toString("latin1");
      let index;
      while ((index = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (data !== null) {
          if (line === ".") { seen.message = data; data = null; reply(failAt === "message" ? "554 no" : "250 queued"); } else data += line + "\r\n";
          continue;
        }
        const verb = line.split(" ")[0].toUpperCase();
        seen.commands.push(verb);
        if (verb === "EHLO") {
          const caps = capabilities ?? ["AUTH PLAIN LOGIN"];
          const list = [...(mode === "starttls" && startTlsAdvertised && !socket.encrypted ? ["STARTTLS"] : []), ...caps];
          reply(["250-test", ...list.slice(0, -1).map(x => "250-" + x), "250 " + list.at(-1)].join("\r\n"));
        } else if (verb === "STARTTLS") {
          reply("220 go");
          socket.removeListener("data", onData);
          const secured = new tls.TLSSocket(socket, { isServer: true, secureContext: tls.createSecureContext(pair) });
          secured.on("data", onData);
          secured.on("error", () => {});
          socket = secured;
        } else if (verb === "AUTH") {
          seen.auth += 1;
          seen.authLine = line;
          reply(failAt === "auth" ? "535 bad credentials" : "235 ok");
        } else if (verb === "MAIL") reply("250 ok");
        else if (verb === "RCPT") reply(failAt === "rcpt" ? "451 try later" : "250 ok");
        else if (verb === "DATA") { data = ""; reply("354 go"); }
        else if (verb === "QUIT") { reply("221 bye"); socket.end(); } else reply("502 no");
      }
    };
    socket.on("data", onData);
    socket.on("error", () => {});
    reply("220 test ready");
  };
  const server = mode === "tls" ? tls.createServer(pair, handle) : net.createServer(handle);
  server.on("tlsClientError", () => {});
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, seen })));
}
const base = (port, extra = {}) => ({ host: "localhost", port, security: "tls", user: "mailer", password, from: "no-reply@renttruth.example",
  timeoutMs: 5_000, heloName: "localhost", ca: good?.cert, ...extra });
const message = { to: "resident@example.org", subject: "Confirm", text: "Open https://renttruth.example/verify-email#token=SECRETTOKEN123" };
const decodeBody = raw => Buffer.from(raw.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8");

test("SMTP over implicit TLS delivers a message and authenticates only inside TLS", { skip: !canTls }, async () => {
  const { server, port, seen } = await smtpServer();
  try {
    await sendSmtp(base(port), message);
    assert.deepEqual(seen.commands.filter(verb => verb !== "QUIT"), ["EHLO", "AUTH", "MAIL", "RCPT", "DATA"]);
    assert.match(seen.authLine, /^AUTH PLAIN /);
    assert.match(seen.message, /^From: <no-reply@renttruth\.example>/m);
    assert.match(seen.message, /^To: <resident@example\.org>/m);
    assert.match(decodeBody(seen.message), /SECRETTOKEN123/);
  } finally { server.close(); }
});

test("SMTP with STARTTLS works, and a server that does not offer STARTTLS is refused before any credential is sent", { skip: !canTls }, async () => {
  const ok = await smtpServer({ mode: "starttls" });
  try {
    await sendSmtp(base(ok.port, { security: "starttls" }), message);
    assert.deepEqual(ok.seen.commands.filter(verb => verb !== "QUIT"), ["EHLO", "STARTTLS", "EHLO", "AUTH", "MAIL", "RCPT", "DATA"]);
  } finally { ok.server.close(); }
  const plain = await smtpServer({ mode: "starttls", startTlsAdvertised: false });
  try {
    await assert.rejects(sendSmtp(base(plain.port, { security: "starttls" }), message), error => error instanceof MailDeliveryError && error.kind === "tls_required");
    assert.equal(plain.seen.auth, 0, "no credentials on a connection without TLS");
    assert.ok(!plain.seen.commands.includes("MAIL"));
  } finally { plain.server.close(); }
});

test("SMTP refuses an untrusted certificate and a wrong host name, and sends no credentials", { skip: !canTls }, async () => {
  const untrusted = await smtpServer();
  try {
    await assert.rejects(sendSmtp(base(untrusted.port, { ca: undefined }), message), error => error.kind === "tls");
    assert.equal(untrusted.seen.auth, 0);
  } finally { untrusted.server.close(); }
  const mismatched = await smtpServer({ pair: wrong });
  try {
    await assert.rejects(sendSmtp(base(mismatched.port, { ca: wrong.cert }), message), error => error.kind === "tls");
    assert.equal(mismatched.seen.auth, 0);
  } finally { mismatched.server.close(); }
});

test("SMTP failures carry only a kind and a code, never the password, address or link", { skip: !canTls }, async () => {
  for (const failAt of ["auth", "rcpt", "message"]) {
    const { server, port } = await smtpServer({ failAt });
    try {
      await assert.rejects(sendSmtp(base(port), message), error => {
        const text = JSON.stringify({ message: error.message, kind: error.kind, code: error.code, stack: String(error.stack).split("\n")[0] });
        assert.ok(error instanceof MailDeliveryError);
        assert.ok(!text.includes(password) && !text.includes("resident@example.org") && !text.includes("SECRETTOKEN"));
        return true;
      });
    } finally { server.close(); }
  }
});

test("SMTP rejects header injection and unreachable servers", async () => {
  for (const to of ["a@example.org\r\nBcc: x@example.org", "a@example.org\nRCPT TO:<x@example.org>", "<a@example.org>", "a b@example.org"]) {
    await assert.rejects(sendSmtp(base(1), { ...message, to }), error => error.kind === "address");
  }
  const message2 = buildMessage(base(1), { ...message, subject: "Hi\r\nBcc: x@example.org" });
  assert.ok(!/^Bcc:/m.test(message2), "a CR or LF in the subject cannot start a header");
  await assert.rejects(sendSmtp(base(1, { host: "127.0.0.1", timeoutMs: 1_000 }), message), error => error.kind === "connection");
});

test("SMTP settings are validated; there is no way to turn TLS off", () => {
  const valid = { RENTTRUTH_SMTP_HOST: "mail.example.org", RENTTRUTH_SMTP_PORT: "587", RENTTRUTH_SMTP_USER: "u", RENTTRUTH_SMTP_PASSWORD: "p", RENTTRUTH_SMTP_FROM: "no-reply@example.org" };
  const result = readSmtpConfig(valid);
  assert.ok(result.ok);
  assert.equal(result.config.security, "starttls");
  assert.equal(readSmtpConfig({ ...valid, RENTTRUTH_SMTP_PORT: "465" }).config.security, "tls");
  for (const bad of [{ RENTTRUTH_SMTP_SECURITY: "none" }, { RENTTRUTH_SMTP_SECURITY: "plain" }, { RENTTRUTH_SMTP_HOST: "bad host" }, { RENTTRUTH_SMTP_PORT: "0" },
    { RENTTRUTH_SMTP_PORT: "70000" }, { RENTTRUTH_SMTP_FROM: "x" }, { RENTTRUTH_SMTP_USER: "" }, { RENTTRUTH_SMTP_TIMEOUT_MS: "10" }]) {
    const config = readSmtpConfig({ ...valid, ...bad });
    assert.equal(config.ok, false, JSON.stringify(bad));
  }
  assert.equal(readSmtpConfig({}).ok, false);
});

test("auth mail: test transport is kept, production without settings is unavailable, failures are logged without content", { skip: !canTls }, async t => {
  const mail = await import("../src/lib/server/auth-mail.ts");
  const saved = { ...process.env };
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); mail.resetAuthMailConfigurationForTests(); });
  // Test transport (NODE_ENV=test): kept in memory.
  process.env.NODE_ENV = "test";
  await mail.sendAuthMail({ kind: "verification", email: "a@example.org", url: "https://x.example/verify" });
  assert.equal(mail.takeTestAuthMail("verification").url, "https://x.example/verify");
  // Production without settings: unavailable, and the test queue is closed.
  process.env.NODE_ENV = "production";
  mail.resetAuthMailConfigurationForTests();
  assert.equal(mail.authMailTransport(), "none");
  await assert.rejects(mail.sendAuthMail({ kind: "verification", email: "a@example.org", url: "https://x.example" }), /transport is unavailable/);
  assert.throws(() => mail.takeTestAuthMail("verification"), /transport is unavailable/);
});

// ---- Authentication budgets ----------------------------------------------------------------------------------------
function memoryTake() {
  const counters = new Map();
  const take = async (key, max) => { const used = (counters.get(key) ?? 0) + 1; if (used > max) return false; counters.set(key, used); return true; };
  take.used = key => counters.get(key) ?? 0;
  return take;
}
const secret = "a".repeat(40);
const headersFor = ip => new Headers(ip ? { "x-real-ip": ip } : {});

test("one network cannot spend a shared authentication pool; another network is unaffected", async () => {
  const take = memoryTake();
  const attacker = authNetworkKey(headersFor("198.51.100.7"), secret);
  const bystander = authNetworkKey(headersFor("203.0.113.9"), secret);
  let admitted = 0;
  for (let i = 0; i < 2_000; i += 1) {
    if (await admitSignInAttempt(take, { network: attacker, account: `acct-${i}` })) { admitted += 1; await admitSignInPool(take, false); }
  }
  assert.equal(admitted, authLimits.signInPerNetwork);
  assert.equal(take.used("account:sign-in:pool:anonymous"), authLimits.signInPerNetwork, "the pool was charged at most the network limit");
  assert.ok(await admitSignInAttempt(take, { network: bystander, account: "someone" }));
});

test("IPv6 addresses of one /64 share one limit; another /64 and IPv4 do not", async () => {
  const take = memoryTake();
  const keys = new Set();
  for (let i = 0; i < 300; i += 1) keys.add(authNetworkKey(headersFor(`2001:db8:1:2:${i.toString(16)}:aaaa:bbbb:${(i * 7).toString(16)}`), secret));
  keys.add(authNetworkKey(headersFor("2001:db8:1:2::5"), secret));
  keys.add(authNetworkKey(headersFor("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"), secret));
  assert.equal(keys.size, 1);
  const other = authNetworkKey(headersFor("2001:db8:1:3::1"), secret);
  assert.notEqual([...keys][0], other);
  const network = [...keys][0];
  let admitted = 0;
  for (let i = 0; i < 400; i += 1) if (await admitSignInAttempt(take, { network, account: `x${i}` })) admitted += 1;
  assert.equal(admitted, authLimits.signInPerNetwork);
  assert.ok(await admitSignInAttempt(take, { network: other, account: "x" }));
});

test("users behind one NAT keep working (many different accounts) and one account is not locked for everyone", async () => {
  const take = memoryTake();
  const nat = authNetworkKey(headersFor("192.0.2.10"), secret);
  for (let i = 0; i < 40; i += 1) assert.ok(await admitSignInAttempt(take, { network: nat, account: `user-${i}` }), `user ${i}`);
  // Failures against one account from one network lock that pair only.
  const victim = "victim-account";
  const attackerNet = authNetworkKey(headersFor("198.51.100.20"), secret);
  const victimNet = authNetworkKey(headersFor("203.0.113.30"), secret);
  for (let i = 0; i < authLimits.signInPerAccountAndNetwork; i += 1) assert.ok(await admitSignInAttempt(take, { network: attackerNet, account: victim }));
  assert.equal(await admitSignInAttempt(take, { network: attackerNet, account: victim }), false);
  assert.ok(await admitSignInAttempt(take, { network: victimNet, account: victim }), "the owner on another network can still sign in");
});

test("staff have their own pool: exhausting the anonymous pool leaves staff sign-in available", async () => {
  const take = memoryTake();
  for (let i = 0; i < authLimits.signInAnonymousPool; i += 1) assert.ok(await admitSignInPool(take, false));
  assert.equal(await admitSignInPool(take, false), false);
  assert.ok(await admitSignInPool(take, true));
  // An anonymous request never reaches the staff pool: the pool is chosen from the account's role.
  assert.equal(take.used("account:sign-in:pool:staff"), 1);
  const source = read("src/lib/server/auth-http.ts");
  assert.match(source, /admitSignInPool\(takeQuota, policy\.staff\)/);
  assert.match(read("src/lib/server/auth-access.ts"), /AS staff/);
});

test("without the proxy header only the account limit applies, at the strict value", async () => {
  const take = memoryTake();
  assert.equal(authNetworkKey(headersFor(null), secret), null);
  let admitted = 0;
  for (let i = 0; i < 20; i += 1) if (await admitSignInAttempt(take, { network: null, account: "acct" })) admitted += 1;
  assert.equal(admitted, authLimits.signInPerAccountAndNetwork);
});

test("mail and second-factor pools cannot be spent by one network; per-address limits stay silent", async () => {
  const take = memoryTake();
  const attacker = authNetworkKey(headersFor("198.51.100.55"), secret);
  let sent = 0;
  for (let i = 0; i < 500; i += 1) if (await admitMail(take, "register", attacker)) sent += 1;
  assert.equal(sent, authLimits.mailPerNetwork);
  assert.equal(take.used("registration:email-delivery"), authLimits.mailPerNetwork);
  assert.ok(await admitMail(take, "register", authNetworkKey(headersFor("203.0.113.1"), secret)));
  let factor = 0;
  for (let i = 0; i < 1_000; i += 1) if (await admitFactor(take, { network: attacker, challenge: `c${i}` })) factor += 1;
  assert.equal(factor, authLimits.factorPerNetworkPerMinute);
  assert.equal(take.used("account:factor-budget"), authLimits.factorPerNetworkPerMinute);
  // The per-address limit answers with a boolean only; the caller keeps the neutral 202 for it (no account oracle).
  for (let i = 0; i < authLimits.mailPerAddress; i += 1) assert.ok(await admitMailAddress(take, "register", "addr"));
  assert.equal(await admitMailAddress(take, "register", "addr"), false);
  const source = read("src/lib/server/auth-http.ts");
  assert.match(source, /await admitMailAddress\([^)]*\);\s*const delivery = admitted\s*\?\s*mailWork\.tryRun/);
  assert.match(source, /return reply\(202, recovering \? neutralRecovery : neutralVerification\);\n\s+\}\n\s+if \(!\(error instanceof APIError\)/);
});

test("purpose keys are separate and derived, not the raw secret", () => {
  const a = purposeDigest(secret, "address-email", "x");
  assert.notEqual(a, purposeDigest(secret, "network", "x"));
  assert.notEqual(a, purposeDigest("b".repeat(40), "address-email", "x"));
  assert.equal(a, purposeDigest(secret, "address-email", "x"));
  assert.notEqual(purposeKey(secret, "account-quota").toString("hex"), Buffer.from(secret).toString("hex"));
  assert.ok(!/createHmac\("sha256", secret\)/.test(read("src/lib/server/auth-http.ts") + read("src/lib/server/auth-account.ts")));
});

// ---- Public search fairness --------------------------------------------------------------------------------------
test("one client cannot hold all shared search slots; others keep getting served", () => {
  const gate = createClientGate({ slots: 8, perClientSlots: 2, perMinute: 1_000 });
  const held = Array.from({ length: 8 }, () => gate.enter("greedy"));
  assert.equal(held.filter(entry => entry.ok).length, 2);
  assert.ok(held.filter(entry => !entry.ok).every(entry => entry.reason === "client_busy"));
  const others = ["a", "b", "c"].map(client => gate.enter(client));
  assert.ok(others.every(entry => entry.ok), "three other clients are served while the greedy one is capped");
  assert.equal(gate.stats().active, 5);
  held[0].release();
  held[0].release();
  assert.equal(gate.stats().active, 4, "release is idempotent");
  const fill = ["d", "e"].flatMap(client => [gate.enter(client), gate.enter(client)]);
  assert.equal(gate.enter("late").ok, false, "all eight slots in use");
  assert.equal(gate.enter("late").reason, "busy");
  fill.forEach(entry => entry.ok && entry.release());
});

test("search gate: per-minute limit, release on error paths, no key means shared slots only, bounded memory", async () => {
  let time = 0;
  const gate = createClientGate({ slots: 8, perClientSlots: 2, perMinute: 5, now: () => time, maxClients: 10 });
  for (let i = 0; i < 5; i += 1) gate.enter("c").release();
  const limited = gate.enter("c");
  assert.equal(limited.ok, false);
  assert.equal(limited.reason, "rate_limited");
  assert.ok(limited.retryAfter >= 1);
  time += 60_000;
  assert.ok(gate.enter("c").ok);
  assert.equal(gate.enter(null).ok, true);
  for (let i = 0; i < 100; i += 1) gate.enter(`client-${i}`).release?.();
  assert.ok(gate.stats().clients <= 10);
  // Concurrent requests with simulated work: never more than the shared slots, never more than the client's share.
  const busy = createClientGate({ slots: 8, perClientSlots: 2, perMinute: 10_000 });
  let peak = 0, peakClient = 0, active = 0, activeClient = 0, served = 0;
  await Promise.all(Array.from({ length: 200 }, async (_, i) => {
    const mine = i % 4 === 0;
    const entry = busy.enter(mine ? "heavy" : `other-${i % 7}`);
    if (!entry.ok) return;
    served += 1;
    active += 1; peak = Math.max(peak, active);
    if (mine) { activeClient += 1; peakClient = Math.max(peakClient, activeClient); }
    await new Promise(resolve => setTimeout(resolve, 2));
    if (mine) activeClient -= 1;
    active -= 1;
    entry.release();
  }));
  assert.ok(peak <= 8 && peakClient <= 2 && served > 0);
  assert.equal(busy.stats().active, 0);
});

test("request bodies are bounded and the search routes check type and size", async () => {
  const big = new Request("http://x.test", { method: "POST", body: "x".repeat(5_000) });
  assert.equal(await boundedBody(big, 2_048), null);
  const small = new Request("http://x.test", { method: "POST", body: "{\"address\":\"1 Main St\"}" });
  assert.equal((await boundedBody(small, 2_048)).toString(), "{\"address\":\"1 Main St\"}");
  const search = read("src/app/api/building-search/route.ts");
  assert.match(search, /415/);
  assert.match(search, /413/);
  assert.match(search, /boundedBody\(request, maxBodyBytes\)/);
  assert.match(read("src/app/api/address-autocomplete/route.ts"), /createClientGate/);
  assert.ok(!/activeSearches|activeRequests/.test(search + read("src/app/api/address-autocomplete/route.ts")));
});

// ---- nginx --------------------------------------------------------------------------------------------------------
const nginx = read("ops/nginx/renttruth.conf");

test("nginx keys every limit by network, redirects HTTP, hides the version and limits the search endpoints", () => {
  assert.ok(!/\$binary_remote_addr/.test(nginx));
  assert.equal([...nginx.matchAll(/limit_req_zone \$rt_client /g)].length, 8);
  assert.match(nginx, /server \{\s+listen 80;[\s\S]*?return 301 https:\/\/\$server_name\$request_uri;/);
  assert.equal([...nginx.matchAll(/server_tokens off;/g)].length, 2);
  for (const [path, size, zone] of [["building-search", "2k", "rt_search"], ["address-autocomplete", "1k", "rt_autocomplete"]]) {
    const block = nginx.match(new RegExp(`location = /api/${path} \\{[\\s\\S]*?\\n    \\}`))[0];
    assert.match(block, new RegExp(`client_max_body_size ${size};`));
    assert.match(block, new RegExp(`limit_req zone=${zone} `));
    assert.match(block, /limit_conn rt_public_connections/);
  }
  const health = nginx.match(/location = \/api\/health \{[\s\S]*?\n    \}/)[0];
  assert.match(health, /allow 127\.0\.0\.1;[\s\S]*allow ::1;[\s\S]*deny all;/);
});

test("nginx logs keep no query string, no identifiers in paths and only a coarse network", () => {
  const server = nginx.slice(nginx.indexOf("listen 443"));
  assert.ok(!/access_log off/.test(server), "no endpoint is left without a (minimal) log");
  assert.match(nginx, /log_format rt_security '[^']*\$rt_log_net[^']*\$rt_log_uri[^']*'/);
  const format = nginx.match(/log_format rt_security '([^']*)'/)[1];
  assert.ok(!/\$request\b|\$args|\$query_string|\$remote_addr|\$request_uri|\$http_/.test(format));
  assert.match(nginx, /\^\/api\/buildings\/\s+"\/api\/buildings\/\*"/);
  assert.match(nginx, /default\s+"\/other"/);
});

test("the nginx /64 map groups IPv6 addresses of one /64 and leaves IPv4 alone", () => {
  const body = nginx.match(/map \$remote_addr \$rt_client \{([\s\S]*?)\n\}/)[1];
  const rules = [...body.matchAll(/^\s*'~([^']+)'\s+(\S+);/gm)].map(match => [new RegExp(match[1]), match[2]]);
  const key = address => { for (const [rule, value] of rules) { const match = rule.exec(address); if (match) return value.replace(/;$/, "").replace(/\$(\d)/g, (_, n) => match[n]); } return address; };
  const same = [
    ["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2:1:2:3:4", "2001:db8:1:2::5"],
    ["2001:db8:1::5", "2001:db8:1::ffff:1:2", "2001:db8:1:0:0:0:0:9"],
    ["2001:db8::1", "2001:db8:0:0:7:7:7:7", "2001:db8:0::9"],
  ];
  for (const group of same) assert.equal(new Set(group.map(key)).size, 1, group.join(" "));
  assert.equal(key("2001:db8:1::5"), key("2001:db8:1:0:aaaa::1"));
  assert.notEqual(key("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), key("2001:db8:1:3:aaaa:bbbb:cccc:dddd"));
  assert.equal(key("192.0.2.44"), "192.0.2.44");
});

// ---- Scanner readiness --------------------------------------------------------------------------------------------
test("the scanner probe reports readiness, caches briefly and shares one probe among concurrent callers", async () => {
  let time = 0, pings = 0, up = true, exec = true;
  const probe = createScannerProbe("/run/clamav/clamd.ctl", "/opt/renttruth/sanitize", {
    now: () => time, ping: async () => { pings += 1; await new Promise(resolve => setTimeout(resolve, 5)); return up; }, executable: async () => exec,
  });
  const first = await Promise.all(Array.from({ length: 20 }, probe));
  assert.ok(first.every(Boolean));
  assert.equal(pings, 1);
  up = false;
  assert.equal(await probe(), true, "a ready answer is cached for a few seconds");
  time += 11_000;
  assert.equal(await probe(), false);
  time += 1_000;
  assert.equal(await probe(), false, "a failure is cached too, but only briefly");
  assert.equal(pings, 2);
  time += 3_000; up = true; exec = false;
  assert.equal(await probe(), false, "an unusable sanitizer means not ready");
  exec = true; time += 3_000;
  assert.equal(await probe(), true);
  assert.equal(await createScannerProbe("relative.sock", "/x", { ping: async () => true, executable: async () => true })(), false);
  const residency = read("src/lib/server/residency.ts");
  assert.ok(residency.indexOf("deps.scannerReady") < residency.indexOf("boundedBody(request, evidenceMaxBytes)"), "readiness is checked before the body is read");
});

// ---- Database access model ----------------------------------------------------------------------------------------
test("no application role has table privileges on review, evidence, residency, monitor or cache tables", () => {
  const dir = new URL("../supabase/migrations/", import.meta.url);
  const grants = [];
  for (const file of readdirSync(dir)) {
    const sql = readFileSync(new URL(file, dir), "utf8");
    for (const match of sql.matchAll(/grant\s+(?:select|insert|update|delete|truncate|references|trigger|all)\b[^;]*?\bon\s+(?:table\s+)?([^;]+?)\s+to\s+/gi)) {
      grants.push(...match[1].split(",").map(name => name.trim().replace(/"/g, "").toLowerCase()).filter(name => !name.startsWith("function ")));
    }
  }
  const forbidden = grants.filter(name => /^(rt_reviews|rt_evidence|rt_residency|rt_monitor|rt_city_cache)\./.test(name));
  assert.deepEqual(forbidden, [], "access to these schemas goes through SECURITY DEFINER functions only");
  assert.ok(grants.some(name => name.startsWith("rt_access.")), "the allowed narrow reads are still detected");
});

test("SMTP: dot-stuffing and reply-line cap", async () => {
  const { dotStuff } = await import("../src/lib/server/smtp-client.ts");
  assert.equal(dotStuff("a\r\n.b\r\n..c\r\nd"), "a\r\n..b\r\n...c\r\nd");
  assert.equal(dotStuff(".x"), "..x");
});

test("the nginx map gives one key to every textual form of a /64", () => {
  const body = nginx.match(/map \$remote_addr \$rt_client \{([\s\S]*?)\n\}/)[1];
  const rules = [...body.matchAll(/^\s*'~([^']+)'\s+(\S+);/gm)].map(match => [new RegExp(match[1]), match[2]]);
  const key = address => { for (const [rule, value] of rules) { const m = rule.exec(address); if (m) return value.replace(/\$(\d)/g, (_, n) => m[n]); } return address; };
  assert.equal(key("2001:db8:1:0:0:0:0:9"), key("2001:db8:1::9"));
  assert.equal(key("2001:db8:0:0:0:0:0:9"), key("2001:db8::9"));
  assert.equal(key("2001:db8:0:0:5:6:7:8"), key("2001:db8::5:6:7:8"));
  assert.equal(key("2001:db8:1:2:3:4:5:6"), key("2001:db8:1:2::6"));
});

// ---- SMTP bounds and background delivery ---------------------------------------------------------------------------
function hostileServer(onConnect) {
  const state = { closed: 0, connections: 0 };
  const server = tls.createServer(good, socket => {
    state.connections += 1;
    socket.on("error", () => {});
    socket.on("close", () => { state.closed += 1; });
    onConnect(socket);
  });
  server.on("tlsClientError", () => {});
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, state })));
}
const closedWithin = async (state, ms) => { const end = Date.now() + ms; while (state.closed < 1 && Date.now() < end) await new Promise(r => setTimeout(r, 20)); return state.closed; };

test("SMTP: an endless multi-line reply is cut off at the line cap and the connection is closed", { skip: !canTls }, async () => {
  const { server, port, state } = await hostileServer(socket => {
    const timer = setInterval(() => socket.write("220-more\r\n"), 1);
    socket.on("close", () => clearInterval(timer));
  });
  try {
    const started = Date.now();
    await assert.rejects(sendSmtp(base(port, { timeoutMs: 10_000 }), message), error => error.kind === "protocol" && error.message === "Mail delivery failed");
    assert.ok(Date.now() - started < 3_000, "the cap, not the timeout, ended it");
    assert.equal(await closedWithin(state, 2_000), 1);
  } finally { server.close(); }
});

test("SMTP: one oversized reply line is cut off and the connection is closed", { skip: !canTls }, async () => {
  const { server, port, state } = await hostileServer(socket => socket.write("220 " + "x".repeat(200_000) + "\r\n"));
  try {
    await assert.rejects(sendSmtp(base(port, { timeoutMs: 10_000 }), message), error => error.kind === "protocol");
    assert.equal(await closedWithin(state, 2_000), 1);
  } finally { server.close(); }
});

test("SMTP: a server that drips bytes cannot outlast the overall deadline (idle timeout alone would not fire)", { skip: !canTls }, async () => {
  const { server, port, state } = await hostileServer(socket => {
    const timer = setInterval(() => socket.write("2"), 100); // never a full line, never idle for 300 ms
    socket.on("close", () => clearInterval(timer));
  });
  try {
    const started = Date.now();
    await assert.rejects(sendSmtp(base(port, { timeoutMs: 300 }), message), error => error.kind === "timeout");
    const took = Date.now() - started;
    assert.ok(took >= 1_000 && took < 3_000, "ended by the deadline of four timeouts, took " + took);
    assert.equal(await closedWithin(state, 2_000), 1);
  } finally { server.close(); }
});

test("SMTP: a silent server ends by timeout and a refused connection by a connection error", { skip: !canTls }, async () => {
  const { server, port, state } = await hostileServer(() => {});
  try {
    await assert.rejects(sendSmtp(base(port, { timeoutMs: 300 }), message), error => error.kind === "timeout" || error.kind === "greeting");
    assert.equal(await closedWithin(state, 2_000), 1);
  } finally { server.close(); }
  await assert.rejects(sendSmtp(base(port, { timeoutMs: 300 }), message), error => error instanceof MailDeliveryError);
});

test("the work limiter bounds background deliveries, frees slots when work ends or fails, and tolerates synchronous throws", async () => {
  const { createWorkLimiter } = await import("../src/lib/server/background-work.ts");
  const limiter = createWorkLimiter(3);
  const releases = [];
  const started = Array.from({ length: 10 }, () => limiter.tryRun(() => new Promise(resolve => releases.push(resolve))));
  assert.equal(started.filter(Boolean).length, 3);
  assert.equal(limiter.running, 3);
  releases.shift()();
  await started[0];
  assert.equal(limiter.running, 2);
  assert.ok(limiter.tryRun(async () => { throw new Error("late failure"); })?.catch(() => {}));
  await new Promise(r => setTimeout(r, 5));
  assert.equal(limiter.running, 2);
  await assert.rejects(limiter.tryRun(() => { throw new Error("sync"); }), /sync/);
  assert.equal(limiter.running, 2);
  releases.forEach(release => release());
  await Promise.all(started.filter(Boolean));
  assert.equal(limiter.running, 0);
});

test("the mail path answers busy when every delivery slot is taken and runs delivery against the response floor", () => {
  const source = read("src/lib/server/auth-http.ts");
  assert.match(source, /createWorkLimiter\(\d+\)/);
  assert.match(source, /mailWork\.tryRun\(/);
  assert.match(source, /if \(!delivery\) return reply\(429/);
  assert.match(source, /Promise\.race\(\[settled, setTimeout\(/);
  assert.match(source, /outcome === "late"/);
});
