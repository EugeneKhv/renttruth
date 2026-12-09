import "server-only";

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const evidenceMaxBytes = 10_000_000;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const keyPattern = /^[a-zA-Z0-9_-]{1,48}$/;
const magic = Buffer.from("RTE1");
const maxEnvelopeBytes = evidenceMaxBytes + 4 + 1 + 48 + 12 + 16;

export interface EvidenceBlobStore {
  write(id: string, data: Buffer): Promise<void>;
  read(id: string): Promise<Buffer>;
  remove(id: string): Promise<void>;
  list(): AsyncIterable<string>;
}

function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function contains(root: string, candidate: string) {
  const path = relative(root, candidate);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

export async function createFileEvidenceStore(directory: string): Promise<EvidenceBlobStore> {
  if (!isAbsolute(directory)) throw new Error("Evidence storage requires an absolute directory");
  const root = await realpath(directory);
  const info = await lstat(directory);
  const project = await realpath(process.cwd());
  if (!info.isDirectory() || info.isSymbolicLink() || root !== resolve(directory) ||
      contains(project, root) || contains(root, project) ||
      (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) {
    throw new Error("Evidence storage requires a dedicated private directory outside the application");
  }
  function paths(id: string) {
    if (!idPattern.test(id)) throw new Error("Invalid evidence identifier");
    return { final: join(root, id + ".blob"), pending: join(root, id + ".pending") };
  }
  async function removeFile(path: string) {
    try {
      await unlink(path);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
  async function syncDirectory() {
    if (process.platform === "win32") return;
    const handle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await handle.sync(); } finally { await handle.close(); }
  }
  return {
    async write(id, data) {
      const { final, pending } = paths(id);
      await removeFile(pending);
      const handle = await open(/* turbopackIgnore: true */ pending, "wx", 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(pending, final);
      await syncDirectory();
    },
    async read(id) {
      const { final } = paths(id);
      if (!(await lstat(final)).isFile()) throw new Error("Invalid evidence file");
      const handle = await open(/* turbopackIgnore: true */ final, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > maxEnvelopeBytes) throw new Error("Invalid evidence file");
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
    async remove(id) {
      const { final, pending } = paths(id);
      await removeFile(final);
      await removeFile(pending);
      await syncDirectory();
    },
    async *list() {
      const seen = new Set<string>();
      for (const name of await readdir(root)) {
        const id = name.split(".")[0];
        if ((name === id + ".blob" || name === id + ".pending") && idPattern.test(id) && !seen.has(id)) {
          seen.add(id);
          yield id;
        }
      }
    },
  };
}

export interface EvidenceKeys {
  active: string;
  keys: ReadonlyMap<string, Buffer>;
}

export async function readEvidenceKeys(path: string): Promise<EvidenceKeys> {
  if (!isAbsolute(path) || contains(await realpath(process.cwd()), await realpath(path))) {
    throw new Error("Evidence keyring requires a private file outside the application");
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 16384 ||
        (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) {
      throw new Error("Evidence keyring is not private");
    }
    let config: { active?: unknown; keys?: Record<string, unknown> };
    try { config = JSON.parse(await handle.readFile("utf8")); } catch { throw new Error("Invalid evidence keyring"); }
    if (!config || typeof config.active !== "string" || !config.keys || Array.isArray(config.keys) ||
        typeof config.keys !== "object" || !keyPattern.test(config.active)) throw new Error("Invalid evidence keyring");
    const keys = new Map<string, Buffer>();
    for (const [name, key] of Object.entries(config.keys)) {
      if (!keyPattern.test(name) || typeof key !== "string" || !/^[a-f0-9]{64}$/i.test(key)) {
        throw new Error("Invalid evidence keyring");
      }
      keys.set(name, Buffer.from(key, "hex"));
    }
    if (!keys.has(config.active)) throw new Error("Missing active evidence key");
    return { active: config.active, keys };
  } finally {
    await handle.close();
  }
}

function associatedData(id: string, keyId: string) {
  return Buffer.from("RentTruth evidence v1:" + id + ":" + keyId);
}

export function encryptEvidence(id: string, contents: Buffer, ring: EvidenceKeys) {
  const key = ring.keys.get(ring.active);
  if (!key || !keyPattern.test(ring.active) || contents.length < 1 || contents.length > evidenceMaxBytes) {
    throw new Error("Invalid evidence encryption input");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(associatedData(id, ring.active));
  return Buffer.concat([magic, Buffer.from([ring.active.length]), Buffer.from(ring.active), nonce,
    cipher.update(contents), cipher.final(), cipher.getAuthTag()]);
}

export function decryptEvidence(id: string, envelope: Buffer, ring: EvidenceKeys) {
  const nameEnd = 5 + envelope[4];
  if (!envelope.subarray(0, 4).equals(magic) || envelope[4] < 1 || envelope[4] > 48 ||
      envelope.length <= nameEnd + 28 || envelope.length > maxEnvelopeBytes) throw new Error("Invalid evidence envelope");
  const keyId = envelope.toString("utf8", 5, nameEnd);
  const key = ring.keys.get(keyId);
  if (!key || !keyPattern.test(keyId)) throw new Error("Evidence key unavailable");
  const decipher = createDecipheriv("aes-256-gcm", key, envelope.subarray(nameEnd, nameEnd + 12));
  decipher.setAAD(associatedData(id, keyId));
  decipher.setAuthTag(envelope.subarray(-16));
  const contents = Buffer.concat([decipher.update(envelope.subarray(nameEnd + 12, -16)), decipher.final()]);
  return { keyId, contents };
}
