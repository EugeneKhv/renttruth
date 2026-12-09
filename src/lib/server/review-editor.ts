import "server-only";

import { Pool } from "pg";
import { binId } from "../nyc-search.ts";
import type { ReviewEditor } from "../reviews.ts";
import type { ModerationItem, MyReview } from "../review-moderation.ts";
import { moderationReasons } from "../review-moderation.ts";
import { readAccountSession } from "./auth-account.ts";
import { authEnvironment } from "./auth.ts";
import { validatePostgresTransport } from "./postgres-tls.ts";
import { safePostgresErrorCode } from "./postgres-error-code.ts";
import { boundedBody } from "./request-body.ts";
import type { CaseItem, MyCasework } from "../review-casework.ts";
import type { QueueMetric } from "./monitoring-types";

const reply = (status: number, message: string, extra?: object) =>
  Response.json({ message, ...extra }, { status, headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } });

const pools = new Map<string, Pool>();

function pool(staff = false) {
  const name = staff ? "RENTTRUTH_REVIEW_MODERATION_DATABASE_URL" : "RENTTRUTH_REVIEW_DATABASE_URL";
  const existing = pools.get(name);
  if (existing) return existing;
  const connectionString = process.env[name] ?? "";
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("Invalid review database configuration");
  validatePostgresTransport(url);
  const configuredPool = new Pool({ connectionString, max: 3, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  configuredPool.on("error", error => {
    console.error("Unexpected idle review PostgreSQL client error", { code: safePostgresErrorCode(error) });
  });
  pools.set(name, configuredPool);
  return configuredPool;
}

export async function loadReviewEditor(sessionId: string, bin: string) {
  const result = await pool().query<{ editor: ReviewEditor | null }>(
    "SELECT rt_reviews.review_editor($1,$2) AS editor", [sessionId, bin],
  );
  return result.rows[0].editor;
}

export async function listReviewDrafts(sessionId: string) {
  const result = await pool().query<{ bin: string }>("SELECT * FROM rt_reviews.my_drafts($1)", [sessionId]);
  return result.rows;
}

export async function listMyReviews(sessionId: string) {
  return (await pool().query<{ reviews: MyReview[] }>("SELECT rt_reviews.my_reviews($1) AS reviews", [sessionId])).rows[0].reviews;
}

export async function loadModerationQueue(sessionId: string, filter: string, page: number) {
  return (await pool(true).query<{ items: ModerationItem[] }>(
    "SELECT rt_reviews.moderation_queue($1,$2,$3) AS items", [sessionId, filter, page],
  )).rows[0].items;
}

export async function loadReviewQueueMetrics(sessionId: string, area: "authority" | "moderation") {
  return (await pool(true).query<QueueMetric>(
    "SELECT * FROM rt_reviews.queue_metrics($1,$2)", [sessionId, area],
  )).rows;
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

function validScores(value: unknown): value is (number | null)[] {
  return Array.isArray(value) && value.length === 16 &&
    value.every(score => score === null || (typeof score === "number" && Number.isInteger(score) && score >= 0 && score <= 5));
}

export async function listMyCasework(sessionId: string) {
  return (await pool().query<{ result: MyCasework }>(
    "SELECT rt_reviews.my_casework($1) AS result", [sessionId],
  )).rows[0].result;
}

export async function loadCaseworkQueue(sessionId: string, queue: string, page: number) {
  return (await pool(true).query<{ result: CaseItem[] }>(
    "SELECT rt_reviews.casework_queue($1,$2,$3) AS result", [sessionId, queue, page],
  )).rows[0].result;
}

const staffCaseOperations = ["decide-report", "decide-appeal", "decide-response", "decide-authority"];
const caseOperations = ["report-feedback", "appeal", "management-authority", "management-response", ...staffCaseOperations];
const staffCaseScope: Record<string, string> = {
  "decide-report": "report", "decide-appeal": "appeal", "decide-response": "response", "decide-authority": "authority",
};

async function checkStaffCaseScope(sessionId: string, target: string, kind: string) {
  await pool(true).query("SELECT rt_reviews.assert_staff_case_scope($1,$2,$3)", [sessionId, target, kind]);
}

async function caseRequest(sessionId: string, operation: string, body: Record<string, unknown>) {
  const { target, result, reason, text, bin } = body;
  const checked = body.checked === "on";
  const independent = body.independent === "on";
  const db = pool(staffCaseOperations.includes(operation));
  if (operation === "management-authority") {
    if (typeof bin !== "string" || binId(bin) !== bin || typeof text !== "string") return reply(400, "Enter a building BIN and public organization name.");
    await db.query("SELECT rt_reviews.request_authority($1,$2,$3)", [sessionId, bin, text]);
  } else {
    if (!isVersion(target)) return reply(400, "Invalid publication or case.");
    const scope = staffCaseScope[operation];
    if (scope) await checkStaffCaseScope(sessionId, target, scope);
    if (operation === "report-feedback" && typeof reason === "string") {
      await db.query("SELECT rt_reviews.report_feedback($1,$2,$3,$4)", [sessionId, target, body.kind === "response", reason]);
    } else if (operation === "appeal" && typeof text === "string") {
      await db.query("SELECT rt_reviews.submit_appeal($1,$2,$3)", [sessionId, target, text]);
    } else if (operation === "management-response" && typeof text === "string") {
      await db.query("SELECT rt_reviews.submit_response($1,$2,$3)", [sessionId, target, text]);
    } else if (operation === "decide-authority" && typeof result === "string") {
      await db.query("SELECT rt_reviews.decide_authority($1,$2,$3,$4)", [sessionId, target, result, checked]);
    } else if (operation === "decide-report" && typeof result === "string" && typeof reason === "string") {
      await db.query("SELECT rt_reviews.decide_report($1,$2,$3,$4)", [sessionId, target, result, reason]);
    } else if (operation === "decide-appeal" && typeof result === "string" && typeof reason === "string") {
      await db.query("SELECT rt_reviews.decide_appeal($1,$2,$3,$4,$5)", [sessionId, target, result, reason, independent]);
    } else if (operation === "decide-response" && typeof result === "string" && typeof reason === "string") {
      if (result === "approved" && !checked) return reply(400, "Confirm the privacy and policy check.");
      await db.query("SELECT rt_reviews.decide_response($1,$2,$3,$4)", [sessionId, target, result, reason]);
    } else return reply(400, "Complete the required fields.");
  }
  return reply(200, operation === "report-feedback" ? "Report received." : "Submitted.");
}

export async function reviewRequest(request: Request, operation: string) {
  if (request.method !== "POST" || !["save", "submit", "withdraw", "moderate", "history", ...caseOperations].includes(operation)) return reply(404, "Not found.");
  try {
    const fetchSite = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== authEnvironment().origin || (fetchSite && fetchSite !== "same-origin")) {
      return reply(403, "This request could not be accepted.");
    }
    const session = await readAccountSession(request.headers);
    if (!session) return reply(401, "Sign in to continue.");
    const staff = operation === "moderate" || operation === "history" || staffCaseOperations.includes(operation);
    const permission = operation === "decide-authority" ? "accounts.manage" : "moderation.queue";
    if (staff && (session.policy.method !== "totp" || !session.policy.permissions.includes(permission))) {
      return reply(403, "An authorized staff session is required.");
    }
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return reply(415, "Send a JSON request.");
    const raw = await boundedBody(request, 64_000);
    if (!raw) return reply(413, "The review is too long.");
    let body: Record<string, unknown>;
    try {
      const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
      body = data;
    } catch { return reply(400, "Invalid review."); }

    const sessionId = session.session.id;
    if (caseOperations.includes(operation)) return await caseRequest(sessionId, operation, body);
    if (operation === "history" || operation === "withdraw") {
      if (!isVersion(body.reviewId)) return reply(400, "Invalid review.");
      if (operation === "history") {
        await checkStaffCaseScope(sessionId, body.reviewId, "review");
        const result = await pool(true).query("SELECT rt_reviews.moderation_history($1,$2) AS history", [sessionId, body.reviewId]);
        return reply(200, "History loaded.", { history: result.rows[0].history });
      }
      if (!isVersion(body.revisionId)) return reply(400, "Invalid review revision.");
      await pool().query("SELECT rt_reviews.withdraw_review($1,$2,$3)", [sessionId, body.reviewId, body.revisionId]);
      return reply(200, "Your review was withdrawn.");
    }
    if (operation === "moderate") {
      if (!isVersion(body.revisionId) || typeof body.action !== "string" || typeof body.reason !== "string" ||
          !Object.hasOwn(moderationReasons, body.reason)) return reply(400, "Choose a decision and reason.");
      await checkStaffCaseScope(sessionId, body.revisionId, "revision");
      await pool(true).query("SELECT rt_reviews.moderate($1,$2,$3,$4,$5,$6)",
        [sessionId, body.revisionId, body.action, body.reason, body.checked === true, body.independent === true]);
      return reply(200, "Decision recorded.");
    }
    const bin = typeof body.bin === "string" ? binId(body.bin) : null;
    if (!bin || (body.version !== null && !isVersion(body.version))) return reply(400, "Invalid review.");
    const db = pool();
    if (operation === "submit") {
      if (!isVersion(body.version)) return reply(400, "Save and preview your draft before submitting.");
      await db.query("SELECT rt_reviews.submit_draft($1,$2,$3)", [session.session.id, bin, body.version]);
      return reply(200, "Your review was submitted for moderation.");
    }
    if (typeof body.body !== "string" || body.body.length > 10000 || body.body.includes("\0") || !validScores(body.scores) ||
        typeof body.step !== "number" || !Number.isInteger(body.step) || body.step < 0 || body.step > 3) {
      return reply(400, "Check the review text and ratings.");
    }
    const result = await db.query<{ version: string }>("SELECT rt_reviews.save_draft($1,$2,$3,$4,$5,$6) AS version",
      [session.session.id, bin, body.version, body.body, body.scores, body.step]);
    return reply(200, "Private draft saved.", { version: result.rows[0].version });
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "42501") return reply(403, ["save","submit"].includes(operation)
      ? "A current residency verification is required for this building." : "You cannot act on this review.");
    if (code === "RT011") return reply(409, "This review changed. Refresh before trying again.");
    if (code === "RT013") return reply(429, "You have reached the submission limit. Try again later.");
    if (code === "RT014") return reply(403, "This case is unavailable to this staff account.");
    if (code === "RT015") return reply(409, "This revision failed the publication privacy check. Request changes from the author.");
    if (code === "22023") return reply(400, "This action or reason is unavailable.");
    if (code === "RT010") return reply(409, "This draft changed or was submitted elsewhere. Reload before saving again.");
    if (code === "23514") return reply(400, operation === "moderate"
      ? "Publication requires a current residency verification." : "Add a written review before submitting.");
    return reply(503, "Reviews are temporarily unavailable. Try again later.");
  }
}
