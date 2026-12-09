import { readAccountSession } from "@/lib/server/auth-account";
import { authEnvironment } from "@/lib/server/auth";
import { boundedBody } from "@/lib/server/request-body";
import { changeAssignment } from "@/lib/server/staff-console";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const reasons = new Set(["operator", "workload", "conflict"]);

function reply(status: number, message: string, reauthRequired = false) {
  return Response.json({ message, reauthRequired }, { status, headers });
}

export async function POST(request: Request) {
  try {
    const site = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== authEnvironment().origin || (site && site !== "same-origin")) {
      return reply(403, "This request could not be accepted.");
    }
    const session = await readAccountSession(request.headers);
    if (!session) return reply(401, "Sign in again to continue.");
    if (session.policy.role === "user" || session.policy.method !== "totp" || !session.policy.staffAlive ||
        !session.policy.permissions.includes("residency.assign")) {
      return reply(403, "Assignment access is unavailable.");
    }
    if (!session.policy.assignmentReauthenticated) return reply(403, "Confirm your identity again.", true);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
      return reply(415, "Send a JSON request.");
    }
    const raw = await boundedBody(request, 4096);
    if (!raw) return reply(413, "Request too large.");
    let body: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      body = value as Record<string, unknown>;
    } catch {
      return reply(400, "Invalid assignment request.");
    }
    const { caseId, reviewer, revision, reason } = body;
    if (typeof revision !== "string" || !uuid.test(revision)) {
      return reply(400, "Refresh the queue to get the current assignment version.");
    }
    if (typeof caseId !== "string" || !uuid.test(caseId) ||
        (reviewer !== null && (typeof reviewer !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(reviewer))) ||
        typeof reason !== "string" || !reasons.has(reason)) {
      return reply(400, "Choose an eligible reviewer and a reason, or confirm an existing assignment removal.");
    }
    const action = await changeAssignment(session.session.id, caseId, reviewer, revision, reason);
    return reply(200, { unassigned: "Assignment removed.", assigned: "Reviewer assigned.", reassigned: "Reviewer reassigned." }[action]);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "RT016") return reply(403, "Confirm your identity again.", true);
    if (code === "RT015") return reply(409, "This assignment changed. Refresh the queue and review the case before trying again.");
    if (code === "42501") return reply(403, "The case or reviewer is no longer eligible.");
    if (code === "22023") return reply(400, "Check the assignment details.");
    return reply(503, "Assignments are temporarily unavailable. Refresh the queue before trying again.");
  }
}
