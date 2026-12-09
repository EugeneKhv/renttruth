import "server-only";

import { Pool, type PoolClient } from "pg";
import {
  createFileEvidenceStore, decryptEvidence, encryptEvidence, readEvidenceKeys,
  type EvidenceBlobStore, type EvidenceKeys,
} from "./evidence-files.ts";
import { createEvidenceProcessor, evidenceFormat, type EvidenceProcessor } from "./evidence-processing.ts";
import { validatePostgresTransport } from "./postgres-tls.ts";

async function transaction<T>(pool: Pool, action: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query("BEGIN");
    const result = await action(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    try { await db.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    db.release(discard);
  }
}

export function evidencePool(connectionString: string) {
  try {
    const url = new URL(connectionString);
    if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("Invalid PostgreSQL protocol");
    validatePostgresTransport(url);
  } catch {
    throw new Error("Invalid evidence PostgreSQL configuration");
  }
  return new Pool({
    connectionString, max: 3, connectionTimeoutMillis: 3_000,
    statement_timeout: 10_000, idle_in_transaction_session_timeout: 20_000,
  });
}

// sessionId is an internal ID derived from authoritative authentication, never request body input.
export function evidenceService(pool: Pool, store: EvidenceBlobStore, keys: EvidenceKeys, processEvidence: EvidenceProcessor) {
  return {
    async discard(sessionId: string, caseId: string, id: string) {
      const result = await pool.query<{ removed: boolean }>(
        "SELECT rt_evidence.discard_draft($1,$2,$3) AS removed", [sessionId, caseId, id],
      );
      return result.rows[0].removed;
    },

    async submit(sessionId: string, caseId: string) {
      await pool.query("SELECT rt_evidence.submit_case($1,$2)", [sessionId, caseId]);
    },

    async upload(sessionId: string, caseId: string, raw: Buffer) {
      const format = evidenceFormat(raw);
      const result = await pool.query<{ id: string }>("SELECT rt_evidence.reserve($1, $2) AS id", [sessionId, caseId]);
      const id = result.rows[0].id;
      try {
        const clean = await processEvidence(raw, format);
        if (evidenceFormat(clean.contents) !== clean.mediaType || clean.mediaType !== (format === "application/pdf" ? format : "image/png")) {
          throw new Error("Invalid processed evidence");
        }
        const encrypted = encryptEvidence(id, clean.contents, keys);
        await transaction(pool, async db => {
          const inputs = [sessionId, id];
          const locked = await db.query<{ allowed: boolean }>("SELECT rt_evidence.lock_upload($1,$2) AS allowed", inputs);
          if (!locked.rows[0].allowed) throw new Error("Evidence upload unavailable");
          await store.write(id, encrypted);
          const finished = await db.query<{ allowed: boolean }>(
            "SELECT rt_evidence.finish_upload($1,$2,$3,$4) AS allowed", [...inputs, clean.mediaType, clean.contents.length],
          );
          if (!finished.rows[0].allowed) throw new Error("Evidence upload unavailable");
        });
        return id;
      } catch {
        // A failed or ambiguous commit may have succeeded. Cancellation only removes a reservation.
        await pool.query("SELECT rt_evidence.cancel_upload($1,$2)", [sessionId, id]).catch(() => {});
        throw new Error("Evidence upload unavailable");
      }
    },

    async download(sessionId: string, id: string) {
      try {
        const result = await transaction(pool, async db => {
          const result = await db.query<{ media_type: string; bytes: number }>(
            "SELECT * FROM rt_evidence.read_document($1,$2)", [sessionId, id],
          );
          const document = result.rows[0];
          if (!document) return null;
          let contents: Buffer;
          try {
            ({ contents } = decryptEvidence(id, await store.read(id), keys));
            if (contents.length !== document.bytes || evidenceFormat(contents) !== document.media_type) {
              throw new Error("Invalid evidence contents");
            }
          } catch {
            await db.query("SELECT rt_evidence.record_document_denial($1,'storage_unavailable')", [sessionId]);
            return "unavailable";
          }
          const delivery = await db.query<{ allowed: boolean }>(
            "SELECT rt_evidence.finish_document_delivery($1,$2) AS allowed", [sessionId, id],
          );
          if (!delivery.rows[0].allowed) return null;
          const extension = document.media_type === "application/pdf" ? "pdf" : "png";
          return new Response(new Uint8Array(contents), {
            headers: {
              "Content-Type": document.media_type,
              "Content-Disposition": `attachment; filename="evidence.${extension}"`,
              "Cache-Control": "private, no-store, max-age=0",
              "X-Content-Type-Options": "nosniff",
              "Referrer-Policy": "no-referrer",
              "Content-Security-Policy": "sandbox",
            },
          });
        });
        if (result === "unavailable") throw new Error("Evidence storage unavailable");
        return result;
      } catch {
        throw new Error("Evidence download unavailable");
      }
    },
  };
}

export async function createEvidenceService() {
  const store = await createFileEvidenceStore(process.env.RENTTRUTH_EVIDENCE_DIRECTORY ?? "");
  const keys = await readEvidenceKeys(process.env.RENTTRUTH_EVIDENCE_KEYRING ?? "");
  const processor = createEvidenceProcessor(
    process.env.RENTTRUTH_EVIDENCE_CLAMD_SOCKET ?? "/run/clamav/clamd.ctl",
    process.env.RENTTRUTH_EVIDENCE_SANITIZER ?? "",
  );
  const pool = evidencePool(process.env.RENTTRUTH_EVIDENCE_DATABASE_URL ?? "");
  return { ...evidenceService(pool, store, keys, processor), close: () => pool.end() };
}

export function evidenceMaintenance(pool: Pool, store: EvidenceBlobStore) {
  async function pruneFiles() {
    for await (const id of store.list()) await pool.query("SELECT rt_evidence.track_orphan($1)", [id]);
    const expired = await pool.query<{ count: number }>("SELECT rt_evidence.expire_documents(100) AS count");
    let deleted = 0;
    let deferred = 0;
    for (let index = 0; index < 100; index++) {
      const state = await transaction(pool, async db => {
        const result = await db.query<{ id: string | null }>("SELECT rt_evidence.next_deletion() AS id");
        const id = result.rows[0].id;
        if (!id) return "empty";
        const removed = await store.remove(id).then(() => true, () => false);
        await db.query("SELECT rt_evidence.finish_deletion($1,$2)", [id, removed]);
        return removed ? "deleted" : "deferred";
      });
      if (state === "empty") break;
      if (state === "deleted") deleted++;
      else deferred++;
    }
    return { expired: expired.rows[0].count, deleted, deferred };
  }

  return {
    async run() {
      try {
        await pool.query("SELECT rt_evidence.prune_residency_audit()");
      } catch (error) {
        await pool.query("SELECT rt_monitor.record_journal_failure()").catch(() => {});
        await pool.query("SELECT rt_monitor.record_evidence_cleanup(false)").catch(() => {});
        throw error;
      }
      try {
        const result = await pruneFiles();
        await pool.query("SELECT rt_monitor.record_evidence_cleanup(true)");
        return result;
      } catch (error) {
        await pool.query("SELECT rt_monitor.record_evidence_cleanup(false)").catch(() => {});
        throw error;
      }
    },

    async rotate(keys: EvidenceKeys) {
      let rotated = 0;
      let unavailable = 0;
      for await (const id of store.list()) {
        try {
          const changed = await transaction(pool, async db => {
            const result = await db.query<{ locked: boolean }>("SELECT rt_evidence.lock_for_rotation($1) AS locked", [id]);
            if (!result.rows[0].locked) return false;
            const document = decryptEvidence(id, await store.read(id), keys);
            if (document.keyId === keys.active) return false;
            await store.write(id, encryptEvidence(id, document.contents, keys));
            return true;
          });
          if (changed) rotated++;
        } catch {
          unavailable++;
        }
      }
      return { rotated, unavailable };
    },
  };
}
