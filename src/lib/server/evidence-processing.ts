import "server-only";

import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { access, constants } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { evidenceMaxBytes } from "./evidence-files.ts";

export type EvidenceFormat = "application/pdf" | "image/png" | "image/jpeg";
export type CleanEvidence = { mediaType: Exclude<EvidenceFormat, "image/jpeg">; contents: Buffer };
export type EvidenceProcessor = (contents: Buffer, format: EvidenceFormat) => Promise<CleanEvidence>;

export function evidenceFormat(contents: Buffer): EvidenceFormat {
  if (contents.length < 8 || contents.length > evidenceMaxBytes) throw new Error("Invalid evidence size");
  if (contents.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (contents.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (/^%PDF-\d\.\d/.test(contents.toString("ascii", 0, 8))) return "application/pdf";
  throw new Error("Unsupported evidence format");
}

function scan(socket: string, data: Buffer) {
  return new Promise<void>((resolve, reject) => {
    const client = createConnection({ path: socket });
    let answer = "";
    const timeout = setTimeout(() => client.destroy(new Error("Evidence scan timed out")), 20_000);
    client.once("connect", () => {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(data.length);
      client.end(Buffer.concat([Buffer.from("zINSTREAM\0"), size, data, Buffer.alloc(4)]));
    });
    client.on("data", chunk => {
      answer += chunk.toString("ascii");
      if (answer.length > 1024) client.destroy(new Error("Invalid evidence scanner response"));
    });
    client.once("error", () => reject(new Error("Evidence scanner unavailable")));
    client.once("close", () => {
      clearTimeout(timeout);
      if (answer === "stream: OK\0") resolve();
      else reject(new Error("Evidence failed malware screening"));
    });
  });
}

function sanitize(script: string, data: Buffer, format: EvidenceFormat) {
  return new Promise<Buffer>((resolve, reject) => {
    const args = [
      "--unshare-all", "--disable-userns", "--die-with-parent", "--new-session", "--clearenv",
      "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
      "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "--ro-bind", "/etc/fonts", "/etc/fonts", "--size", "134217728", "--tmpfs", "/tmp", "--dev", "/dev",
      "--ro-bind", script, "/sanitize.py", "--chdir", "/tmp",
      "--setenv", "PATH", "/usr/bin", "--setenv", "LC_ALL", "C",
      "/usr/bin/python3", "/sanitize.py", format,
    ];
    const child = spawn("/usr/bin/bwrap", args, { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    const timeout = setTimeout(() => child.kill("SIGKILL"), 40_000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= evidenceMaxBytes) chunks.push(chunk);
      else child.kill("SIGKILL");
    });
    child.stdin.on("error", () => child.kill("SIGKILL"));
    child.once("error", () => reject(new Error("Evidence sanitizer unavailable")));
    child.once("close", code => {
      clearTimeout(timeout);
      if (code !== 0 || size < 1 || size > evidenceMaxBytes) reject(new Error("Evidence sanitization failed"));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(data);
  });
}

export function createEvidenceProcessor(socket: string, script: string): EvidenceProcessor {
  if (process.platform !== "linux" || !isAbsolute(socket) || !isAbsolute(script)) {
    throw new Error("Evidence processing requires the isolated Linux tools");
  }
  return async (raw, format) => {
    await scan(socket, raw);
    const contents = await sanitize(script, raw, format);
    const mediaType = format === "application/pdf" ? "application/pdf" : "image/png";
    if (evidenceFormat(contents) !== mediaType) throw new Error("Invalid sanitized evidence");
    await scan(socket, contents);
    return { mediaType, contents };
  };
}

/**
 * Readiness of the file scanner, checked before an upload is accepted so that the visitor is told at once and a
 * 10 MB body is not read for nothing: ClamAV answers PING with PONG and the sanitizer script is executable.
 * The answer is cached briefly (longer when ready) so that the probe itself cannot be used to load the scanner.
 */
export function createScannerProbe(socket: string, sanitizer: string, options: {
  timeoutMs?: number; now?: () => number; ping?: (socket: string, timeoutMs: number) => Promise<boolean>;
  executable?: (path: string) => Promise<boolean>;
} = {}) {
  const timeoutMs = options.timeoutMs ?? 1_500;
  const now = options.now ?? Date.now;
  const ping = options.ping ?? ((path: string, wait: number) => new Promise<boolean>(resolve => {
    const client = createConnection({ path });
    let answer = "";
    const finish = (ok: boolean) => { clearTimeout(timer); client.destroy(); resolve(ok); };
    const timer = setTimeout(() => finish(false), wait);
    client.once("connect", () => client.write("zPING\0"));
    client.on("data", chunk => { answer += chunk.toString("ascii"); if (answer.length >= 5) finish(answer.startsWith("PONG")); });
    client.once("error", () => finish(false));
    client.once("close", () => finish(answer.startsWith("PONG")));
  }));
  const executable = options.executable ?? (path => access(path, constants.X_OK).then(() => true, () => false));
  let cached: { ready: boolean; until: number } | undefined;
  let running: Promise<boolean> | undefined;
  return async function scannerReady() {
    if (cached && cached.until > now()) return cached.ready;
    running ??= (async () => {
      const ready = isAbsolute(socket) && isAbsolute(sanitizer) && await executable(sanitizer) && await ping(socket, timeoutMs);
      cached = { ready, until: now() + (ready ? 10_000 : 2_000) };
      return ready;
    })().finally(() => { running = undefined; });
    return running;
  };
}
