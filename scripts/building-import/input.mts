import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parse } from "csv-parse";
import { open, type Entry, type ZipFile } from "yauzl";

export type Row = Record<string, string>;
export type SourceStamp = { datasetId: string; revision: string; releasedAt: string; sha256: string };
export type Snapshot = SourceStamp & {
  path: string; retrievedAt: string; url: string; bytes: number; metadataBefore: string; metadataAfter: string;
};
export const footprintFields = "bin doitt_id base_bbl mappluto_bbl last_edited_date".split(" ");
export const addressFields = "boro block lot bin lhnd hhnd stname addrtype zipcode".split(" ");
export const lotFields = "boro block lot billboro billblock billlot condoflag".split(" ");

function date(value: unknown, label: string) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new Error(`Invalid UTC timestamp: ${label}`);
  const canonical = new Date(value).toISOString();
  if (canonical.slice(0, 19) !== value.slice(0, 19)) throw new Error(`Invalid UTC timestamp: ${label}`);
  return canonical;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid count or size: ${label}`);
  return value;
}

export function checkRowCount(source: string, actual: number, expected: number) {
  if (actual !== expected) throw new Error(`Incomplete ${source}: expected ${expected} rows, read ${actual}`);
}

export async function manifest(path: string) {
  const data = JSON.parse(await readFile(path, "utf8"));
  if (!data || typeof data !== "object" || typeof data.padVersion !== "string" ||
      !/^\d{2}[a-d]$/i.test(data.padVersion)) throw new Error("Invalid manifest or PAD version");
  const padVersion = data.padVersion.toLowerCase() as string;
  async function source(key: string, datasetId: string, isPad = false): Promise<Snapshot> {
    const item = data[key];
    if (!item || item.datasetId !== datasetId || typeof item.path !== "string" || !item.path ||
        typeof item.metadataBefore !== "string" || !item.metadataBefore ||
        typeof item.metadataAfter !== "string" || !item.metadataAfter ||
        typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(item.sha256) ||
        typeof item.url !== "string") throw new Error(`Invalid manifest source: ${key}`);
    const url = new URL(item.url);
    const expectedPath = isPad ? `/download/${datasetId}/application/zip` : `/resource/${datasetId}.csv`;
    if (url.origin !== "https://data.cityofnewyork.us" || url.pathname !== expectedPath ||
        url.username || url.password || url.hash ||
        [...url.searchParams.keys()].some(parameter => isPad || !["$select", "$limit", "$order"].includes(parameter))) {
      throw new Error(`Unexpected source URL: ${key}`);
    }
    const retrievedAt = date(item.retrievedAt, `${key}.retrievedAt`);
    const releasedAt = date(isPad ? item.viewLastModifiedUtc : item.rowsUpdatedAtUtc, `${key}.release timestamp`);
    if (releasedAt > retrievedAt) throw new Error(`Source release is later than retrieval: ${key}`);
    const metadataBefore = resolve(path, "..", item.metadataBefore);
    const metadataAfter = resolve(path, "..", item.metadataAfter);
    if (metadataBefore === metadataAfter) throw new Error(`Provide separate before and after metadata: ${key}`);
    for (const metadataPath of [metadataBefore, metadataAfter]) {
      const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
      const actualTime = isPad ? metadata?.viewLastModified : metadata?.rowsUpdatedAt;
      const actualVersion = typeof metadata?.description === "string"
        ? /Current version:\s*(\d{2}[a-d])\b/i.exec(metadata.description)?.[1].toLowerCase() : null;
      if (metadata?.id !== datasetId || !Number.isSafeInteger(actualTime) ||
          actualTime * 1000 !== Date.parse(releasedAt) ||
          (isPad && (actualVersion !== padVersion || metadata.blobMimeType !== "application/zip"))) {
        throw new Error(`Source metadata or revision mismatch: ${key}`);
      }
    }
    return {
      path: resolve(path, "..", item.path),
      sha256: item.sha256.toLowerCase(),
      retrievedAt, releasedAt, datasetId, url: url.href, metadataBefore, metadataAfter,
      revision: isPad ? padVersion : releasedAt,
      bytes: positiveInteger(item.bytes, `${key}.bytes`),
    };
  }
  const buildingRows = positiveInteger(data.building?.expectedRows, "building.expectedRows");
  const pointsRows = positiveInteger(data.points?.expectedRows, "points.expectedRows");
  const adr = positiveInteger(data.pad?.expectedAdr, "pad.expectedAdr");
  const bbl = positiveInteger(data.pad?.expectedBbl, "pad.expectedBbl");
  const [building, points, pad] = await Promise.all([
    source("building", "5zhs-2jue"), source("points", "u9wf-3gbt"), source("pad", "bc8t-ecyu", true),
  ]);
  return { building, points, pad, padVersion, expected: { building: buildingRows, points: pointsRows, adr, bbl } };
}

export async function verify(source: Snapshot) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(source.path)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  if (bytes !== source.bytes) throw new Error(`Byte count mismatch: ${source.path}`);
  if (hash.digest("hex") !== source.sha256) throw new Error(`SHA-256 mismatch: ${source.path}`);
}

export async function csv(
  stream: Readable, required: string[], consume: (row: Row, number: number, endLine: number) => void,
  options: { hash?: string; bytes?: number; ascii?: boolean } = {},
) {
  let header = false;
  let rows = 0;
  let bytes = 0;
  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parser = parse({
    bom: true,
    info: true,
    max_record_size: 4 * 1024 * 1024,
    columns(names: string[]) {
      header = true;
      if (new Set(names).size !== names.length || !required.every(name => names.includes(name))) {
        throw new Error(`Invalid CSV header. Required columns: ${required.join(", ")}`);
      }
      return names;
    },
  });
  await pipeline(stream, async function* (source) {
    for await (const chunk of source as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (chunk.includes(0) || (options.ascii && chunk.some(byte => byte > 127))) {
        throw new Error("Invalid CSV encoding");
      }
      if (options.hash) hash.update(chunk);
      yield decoder.decode(chunk, { stream: true });
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  }, parser, async (records) => {
    for await (const entry of records) {
      const { record, info } = entry as { record: Row; info: { lines: number } };
      consume(record, ++rows, info.lines);
    }
  });
  if (!header || !rows) throw new Error("CSV is missing its header or data");
  if (options.bytes !== undefined && bytes !== options.bytes) throw new Error("CSV byte count mismatch");
  if (options.hash && hash.digest("hex") !== options.hash) throw new Error("CSV SHA-256 mismatch");
  return rows;
}

export async function padFiles(
  source: Snapshot,
  consume: (name: string, stream: Readable) => Promise<void>,
) {
  await verify(source);
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    open(source.path, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, file) => {
      if (error) reject(error);
      else resolve(file);
    });
  });
  const allowed = new Set(["bobaadr.txt", "bobabbl.txt"]);
  const found = new Set<string>();
  try {
    if (zip.entryCount > 1000) throw new Error("Too many ZIP entries");
    const entries = zip.eachEntry();
    for await (const entry of entries as AsyncIterable<Entry>) {
      if (!allowed.has(entry.fileName)) continue;
      if (found.has(entry.fileName) || entry.uncompressedSize > 1024 ** 3) {
        throw new Error(`Duplicate or oversized PAD entry: ${entry.fileName}`);
      }
      found.add(entry.fileName);
      const stream = await zip.openReadStreamPromise(entry);
      await consume(entry.fileName, stream);
    }
    if (found.size !== allowed.size) throw new Error("PAD ZIP is missing an expected CSV");
  } finally {
    zip.close();
  }
  await verify(source);
}
