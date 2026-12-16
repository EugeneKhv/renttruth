// A small SMTP client for authentication mail. It talks to any standard SMTP submission server.
// Rules that cannot be switched off: the connection is always TLS (implicit TLS or a mandatory STARTTLS), the
// server certificate and host name are always verified (TLS 1.2 or newer), credentials are sent only after TLS,
// and nothing the server or the message contains ever appears in an error: errors carry a kind and a reply code.
import { randomBytes } from "node:crypto";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

export type SmtpConfig = {
  host: string; port: number; security: "tls" | "starttls"; user?: string; password?: string;
  from: string; fromName?: string; caFile?: string; ca?: string | Buffer; timeoutMs: number; heloName: string;
};
export type MailMessage = { to: string; subject: string; text: string };

export class MailDeliveryError extends Error {
  readonly kind: string;
  readonly code: number | undefined;
  constructor(kind: string, code?: number) {
    super("Mail delivery failed");
    this.name = "MailDeliveryError";
    this.kind = kind;
    this.code = code;
  }
}

const addressPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const hostPattern = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
export const validMailAddress = (value: string) => value.length <= 254 && addressPattern.test(value);
const printable = (value: string) => /^[\x20-\x7e]*$/.test(value);

export function readSmtpConfig(env: Record<string, string | undefined>):
  { ok: true; config: SmtpConfig } | { ok: false; problems: string[] } {
  const get = (name: string) => env[`RENTTRUTH_SMTP_${name}`]?.trim() || undefined;
  const problems: string[] = [];
  const host = get("HOST");
  if (!host || !(hostPattern.test(host) || isIP(host))) problems.push("RENTTRUTH_SMTP_HOST");
  const portText = get("PORT") ?? "465";
  const port = /^\d{1,5}$/.test(portText) ? Number(portText) : NaN;
  if (!(port >= 1 && port <= 65_535)) problems.push("RENTTRUTH_SMTP_PORT");
  const securityText = get("SECURITY") ?? (port === 465 ? "tls" : "starttls");
  // There is deliberately no "none" option.
  if (securityText !== "tls" && securityText !== "starttls") problems.push("RENTTRUTH_SMTP_SECURITY");
  const user = get("USER");
  const password = env.RENTTRUTH_SMTP_PASSWORD;
  if ((user === undefined) !== (password === undefined || password === "")) problems.push("RENTTRUTH_SMTP_USER/PASSWORD");
  if (user !== undefined && (!printable(user) || user.length > 256)) problems.push("RENTTRUTH_SMTP_USER");
  if (password !== undefined && (!printable(password) || password.length > 512)) problems.push("RENTTRUTH_SMTP_PASSWORD");
  const from = get("FROM");
  if (!from || !validMailAddress(from)) problems.push("RENTTRUTH_SMTP_FROM");
  const fromName = get("FROM_NAME");
  if (fromName !== undefined && (!printable(fromName) || /["\\<>]/.test(fromName) || fromName.length > 64)) problems.push("RENTTRUTH_SMTP_FROM_NAME");
  const timeoutText = get("TIMEOUT_MS") ?? "15000";
  const timeoutMs = /^\d{4,5}$/.test(timeoutText) ? Number(timeoutText) : NaN;
  if (!(timeoutMs >= 1_000 && timeoutMs <= 60_000)) problems.push("RENTTRUTH_SMTP_TIMEOUT_MS");
  const heloName = get("HELO_NAME") ?? "localhost";
  if (!hostPattern.test(heloName)) problems.push("RENTTRUTH_SMTP_HELO_NAME");
  const caFile = get("CA_FILE");
  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    config: {
      host: host!, port, security: securityText as "tls" | "starttls", ...(user ? { user, password: password! } : {}),
      from: from!, ...(fromName ? { fromName } : {}), ...(caFile ? { caFile } : {}), timeoutMs, heloName,
    },
  };
}

function encodeHeader(value: string) {
  const clean = value.replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  return printable(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

export function buildMessage(config: SmtpConfig, message: MailMessage) {
  const domain = config.from.split("@")[1];
  const wrapped = Buffer.from(message.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n");
  return [
    `From: ${config.fromName ? `"${config.fromName}" ` : ""}<${config.from}>`,
    `To: <${message.to}>`,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomBytes(16).toString("hex")}@${domain}>`,
    "MIME-Version: 1.0",
    "Auto-Submitted: auto-generated",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapped,
  ].join("\r\n");
}

type Reply = { code: number; lines: string[] };
const maxReplyLines = 100;

/** RFC 5321 transparency: a line of the message that starts with a dot gets a second dot. */
export function dotStuff(message: string) {
  return message.replace(/(^|\r\n)\./g, "$1..");
}

function replyReader(socket: Socket) {
  let buffer = "";
  let pending: Reply = { code: 0, lines: [] };
  const queue: Reply[] = [];
  let waiter: { resolve: (reply: Reply) => void; reject: (error: Error) => void } | undefined;
  let failure: Error | undefined;
  const fail = (error: Error) => { failure ??= error; waiter?.reject(failure); waiter = undefined; };
  const onData = (chunk: Buffer) => {
    buffer += chunk.toString("latin1");
    if (buffer.length > 65_536) return fail(new MailDeliveryError("protocol"));
    let index;
    while ((index = buffer.indexOf("\r\n")) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) return fail(new MailDeliveryError("protocol"));
      pending.code = Number(match[1]);
      pending.lines.push(match[3]);
      if (pending.lines.length > maxReplyLines) return fail(new MailDeliveryError("protocol"));
      if (match[2] === " ") {
        const reply = pending;
        pending = { code: 0, lines: [] };
        if (waiter) { const current = waiter; waiter = undefined; current.resolve(reply); } else queue.push(reply);
      }
    }
  };
  socket.on("data", onData);
  socket.on("error", (error: NodeJS.ErrnoException) => fail(new MailDeliveryError(/^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH|ERR_SSL)/.test(String(error.code)) ? "tls" : "connection")));
  socket.on("close", () => fail(new MailDeliveryError("connection")));
  socket.on("timeout", () => { fail(new MailDeliveryError("timeout")); socket.destroy(); });
  return {
    next(): Promise<Reply> {
      const ready = queue.shift();
      if (ready) return Promise.resolve(ready);
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => { waiter = { resolve, reject }; });
    },
    stop() { socket.off("data", onData); },
  };
}

/** Sends one message. Throws MailDeliveryError (kind and reply code only) on any failure. */
export async function sendSmtp(config: SmtpConfig, message: MailMessage) {
  if (!validMailAddress(message.to) || !validMailAddress(config.from)) throw new MailDeliveryError("address");
  const options = {
    servername: isIP(config.host) ? undefined : config.host,
    minVersion: "TLSv1.2" as const, rejectUnauthorized: true,
    ...(config.ca ? { ca: config.ca } : {}),
  };
  const sockets: Socket[] = [];
  let timedOut = false;
  // The idle timeout alone would let a server that drips one byte at a time keep the connection for ever.
  const deadline = setTimeout(() => { timedOut = true; sockets.forEach(item => item.destroy()); }, config.timeoutMs * 4);
  let socket: Socket;
  let reader: ReturnType<typeof replyReader>;
  try {
    socket = config.security === "tls"
      ? tlsConnect({ host: config.host, port: config.port, ...options })
      : netConnect({ host: config.host, port: config.port });
    sockets.push(socket);
    socket.setTimeout(config.timeoutMs);
    reader = replyReader(socket);
  } catch {
    clearTimeout(deadline);
    sockets.forEach(item => item.destroy());
    throw new MailDeliveryError("connection");
  }
  // Every exit closes every socket, the raw one and the TLS wrapper of STARTTLS.
  const finish = (error?: unknown) => {
    clearTimeout(deadline);
    sockets.forEach(item => item.destroy());
    if (timedOut) throw new MailDeliveryError("timeout");
    if (error instanceof MailDeliveryError) throw error;
    if (error) throw new MailDeliveryError("connection");
  };
  const send = (line: string) => {
    if (/[\r\n]/.test(line)) throw new MailDeliveryError("address");
    socket.write(line + "\r\n");
  };
  const expect = async (accepted: number[], kind: string) => {
    const reply = await reader.next();
    if (!accepted.includes(reply.code)) throw new MailDeliveryError(kind, reply.code);
    return reply;
  };
  try {
    await expect([220], "greeting");
    send(`EHLO ${config.heloName}`);
    let capabilities = (await expect([250], "hello")).lines.map(line => line.toUpperCase());
    if (config.security === "starttls") {
      if (!capabilities.includes("STARTTLS")) throw new MailDeliveryError("tls_required");
      send("STARTTLS");
      await expect([220], "starttls");
      reader.stop();
      const upgraded: TLSSocket = tlsConnect({ socket, ...options });
      upgraded.setTimeout(config.timeoutMs);
      socket = upgraded;
      sockets.push(upgraded);
      reader = replyReader(socket);
      send(`EHLO ${config.heloName}`);
      capabilities = (await expect([250], "hello")).lines.map(line => line.toUpperCase());
    }
    if (config.user !== undefined) {
      const mechanisms = capabilities.filter(line => line.startsWith("AUTH ")).flatMap(line => line.slice(5).split(" "));
      if (mechanisms.includes("PLAIN")) {
        send("AUTH PLAIN " + Buffer.from(`\0${config.user}\0${config.password}`, "utf8").toString("base64"));
        await expect([235], "auth");
      } else if (mechanisms.includes("LOGIN")) {
        send("AUTH LOGIN");
        await expect([334], "auth");
        send(Buffer.from(config.user, "utf8").toString("base64"));
        await expect([334], "auth");
        send(Buffer.from(config.password ?? "", "utf8").toString("base64"));
        await expect([235], "auth");
      } else {
        throw new MailDeliveryError("auth_unsupported");
      }
    }
    send(`MAIL FROM:<${config.from}>`);
    await expect([250], "sender");
    send(`RCPT TO:<${message.to}>`);
    await expect([250, 251], "recipient");
    send("DATA");
    await expect([354], "data");
    socket.write(dotStuff(buildMessage(config, message)) + "\r\n.\r\n");
    await expect([250], "message");
    send("QUIT");
    finish();
  } catch (error) {
    finish(error);
  }
}
