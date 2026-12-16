import "server-only";

import { readAccountSession } from "./auth-account.ts";
import { authEnvironment } from "./auth.ts";
import { createEvidenceService, evidencePool } from "./evidence.ts";
import { evidenceMaxBytes } from "./evidence-files.ts";
import { binId } from "../nyc-search.ts";
import { boundedBody } from "./request-body.ts";
import { documents, connections, reasons } from "../residency.ts";
import { residencyUploadsAllowed } from "./evidence-gate.ts";
import { createScannerProbe } from "./evidence-processing.ts";
import type { QueueMetric } from "./monitoring-types";

export { residencyUploadsAllowed };

const privateHeaders = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
const includes = (value: unknown, list: object): value is string => typeof value === "string" && Object.hasOwn(list, value);

let applicant: ReturnType<typeof evidencePool> | undefined;
let reviewer: ReturnType<typeof evidencePool> | undefined;
let evidence: ReturnType<typeof createEvidenceService> | undefined;

function pool(staff: boolean) {
  if (staff) return reviewer ??= evidencePool(process.env.RENTTRUTH_RESIDENCY_REVIEW_DATABASE_URL ?? "");
  return applicant ??= evidencePool(process.env.RENTTRUTH_RESIDENCY_APPLICATION_DATABASE_URL ?? "");
}

export async function loadMyAssignmentMetrics(sessionId: string) {
  return (await pool(true).query<QueueMetric>(
    "SELECT * FROM rt_residency.my_assignment_metrics($1)", [sessionId],
  )).rows;
}

function files() {
  if (!residencyUploadsAllowed()) throw new Error("Evidence service unavailable");
  evidence ??= createEvidenceService().catch(error => { evidence = undefined; throw error; });
  return evidence;
}

const scannerReady = createScannerProbe(
  process.env.RENTTRUTH_EVIDENCE_CLAMD_SOCKET ?? "/run/clamav/clamd.ctl", process.env.RENTTRUTH_EVIDENCE_SANITIZER ?? "",
);
const dependencies = { session: readAccountSession, pool, files, uploadsAllowed: residencyUploadsAllowed, scannerReady };
type Dependencies = typeof dependencies;

function json(status: number, message: string, extra?: object) {
  return Response.json({ message, ...extra }, { status, headers: privateHeaders });
}

const operations = new Set(["list", "queue", "begin", "upload", "discard", "submit", "appeal", "decide", "download", "recuse"]);
const staffOperations = new Set(["queue", "decide", "download", "recuse"]);

// Only the test process can inject a processor or bypass the Linux acceptance gate.
export async function residencyRequest(request: Request, operation: string, testDependencies?: Dependencies) {
  const deps = process.env.NODE_ENV === "test" && testDependencies ? testDependencies : dependencies;
  if (request.method !== "POST" || !operations.has(operation)) return json(404, "Not found.");
  try {
    const { origin } = authEnvironment();
    const fetchSite = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== origin || (fetchSite && fetchSite !== "same-origin")) {
      return json(403, "This request could not be accepted.");
    }
    const session = await deps.session(request.headers);
    if (!session) return json(401, "Sign in with a verified email to continue.");
    const staff = staffOperations.has(operation);
    if (staff && (session.policy.role === "user" || session.policy.method !== "totp" || !session.policy.staffAlive)) {
      return json(403, "An assigned staff session is required.");
    }
    const sessionId = session.session.id;
    if (staff && !session.policy.permissions.includes("residency.verify")) {
      if (operation === "download") await recordDownloadDenial(deps, sessionId, "unavailable");
      return json(403, "Verification permission is required.");
    }
    if (["upload", "download", "discard"].includes(operation) && !deps.uploadsAllowed()) {
      if (operation === "download") await recordDownloadDenial(deps, sessionId, "file_operations_disabled");
      return json(503, "Document handling is temporarily unavailable.");
    }
    // Before anything is read: a scanner that is not ready means the visitor learns it now, not after a 10 MB upload.
    if (operation === "upload" && !await (deps.scannerReady?.() ?? true)) {
      return json(503, "Document handling is temporarily unavailable.");
    }
    const db = deps.pool(staff);
    if (operation === "upload") {
      const caseId = request.headers.get("x-residency-case");
      if (!isId(caseId)) return json(400, "Invalid application.");
      if (request.headers.get("content-type") !== "application/octet-stream") return json(415, "Send a single document.");
      const allowed = await db.query("SELECT rt_residency.can_upload($1,$2) AS allowed", [sessionId, caseId]);
      if (!allowed.rows[0].allowed) return json(404, "Application unavailable.");
      if (!await quota(db, sessionId, "upload")) return json(429, "Upload limit reached. Try again later.");
      const contents = await boundedBody(request, evidenceMaxBytes);
      if (!contents) return json(413, "The document exceeds 10 MB.");
      await (await deps.files()).upload(sessionId, caseId, contents);
      return json(201, "Document checked and saved.");
    }

    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return json(415, "Send a JSON request.");
    const raw = await boundedBody(request, 4096);
    if (!raw) return json(413, "Request too large.");
    let body: Record<string, unknown>;
    try {
      const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      body = value;
    } catch { return json(400, "Invalid request."); }

    if (operation === "list" || operation === "queue") {
      const result = await db.query("SELECT rt_residency.application_list($1,$2) AS cases", [sessionId, staff]);
      return json(200, "Applications loaded.", { cases: result.rows[0].cases });
    }
    if (operation === "begin") {
      if (typeof body.bin !== "string" || !binId(body.bin) || !["current", "former"].includes(String(body.kind)) ||
          !includes(body.document, documents) || !includes(body.linkage, connections) ||
          (body.kind === "former" ? typeof body.departure !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.departure)
            : body.departure !== null)) return json(400, "Check the building, residence dates and document details.");
      if (!await quota(db, sessionId, "application")) return json(429, "Application limit reached. Try again later.");
      const result = await db.query("SELECT rt_residency.begin_application($1,$2,$3,$4,$5,$6) AS id",
        [sessionId, body.bin, body.kind, body.departure, body.document, body.linkage]);
      return json(201, "Application saved.", { id: result.rows[0].id });
    }
    if (operation === "download") {
      if (!isId(body.documentId)) return json(400, "Invalid document.");
      return await (await deps.files()).download(sessionId, body.documentId) ?? json(404, "Document unavailable.");
    }
    if (!isId(body.caseId)) return json(400, "Invalid application.");
    if (operation === "recuse") {
      if (body.reason !== "personal" && body.reason !== "business") return json(400, "Choose a conflict category.");
      await db.query("SELECT rt_residency.recuse_application($1,$2,$3)", [sessionId, body.caseId, body.reason]);
      return json(200, "Recusal recorded.");
    }
    if (operation === "discard") {
      if (!isId(body.documentId)) return json(400, "Invalid document.");
      return await (await deps.files()).discard(sessionId, body.caseId, body.documentId)
        ? json(200, "Document removed.") : json(404, "Document unavailable.");
    }
    if (operation === "submit") {
      await db.query("SELECT rt_residency.submit_application($1,$2)", [sessionId, body.caseId]);
      return json(200, "Application submitted for review.");
    }
    if (operation === "appeal") {
      if (!await quota(db, sessionId, "appeal")) return json(429, "Appeal limit reached. Try again later.");
      await db.query("SELECT rt_residency.appeal_application($1,$2)", [sessionId, body.caseId]);
      return json(200, "Appeal requested. A different reviewer will review it.");
    }
    if (!["approved", "needs_more", "refused", "suspended", "revoked"].includes(String(body.decision)) ||
        !includes(body.reason, reasons) || body.reason === "recovery" || (body.decision === "approved" && body.confirmed !== true)) {
      return json(400, "Choose a decision and reason, and confirm the evidence checks where required.");
    }
    await db.query("SELECT rt_residency.review_application($1,$2,$3,$4,$5)",
      [sessionId, body.caseId, body.decision, body.reason, body.corroborated === true]);
    return json(200, "Decision recorded.");
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "42501") return json(404, "Application or document unavailable.");
    if (code === "22023" || code === "22007" || code === "22008" || code === "23514" || code === "23505") {
      const message = operation === "begin" ? "Check the building and dates. Former residents must have moved out within the past 24 months."
        : operation === "submit" ? "Submit checked evidence first. If more evidence was requested, add a new document."
        : operation === "upload" ? "This check already has three documents."
        : "The application no longer accepts that action or the evidence is unavailable.";
      return json(400, message);
    }
    if (operation === "upload" && error instanceof Error && ["Invalid evidence size", "Unsupported evidence format", "Evidence upload unavailable"].includes(error.message)) {
      return json(422, "The document could not be accepted. Use a valid PDF, JPEG or PNG up to 10 MB.");
    }
    return json(503, "Verification is temporarily unavailable.");
  }
}

async function recordDownloadDenial(deps: Dependencies, sessionId: string, reason: "unavailable" | "file_operations_disabled") {
  await deps.pool(true).query("SELECT rt_evidence.record_document_denial($1,$2)", [sessionId, reason]);
}

async function quota(db: ReturnType<typeof evidencePool>, sessionId: string, purpose: string) {
  const result = await db.query("SELECT rt_residency.take_quota($1,$2) AS allowed", [sessionId, purpose]);
  return result.rows[0].allowed === true;
}
