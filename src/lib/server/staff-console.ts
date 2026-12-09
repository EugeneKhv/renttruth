import "server-only";

import { evidencePool } from "./evidence";
import type { Role } from "./auth-access";
import type { HealthObservation, QueueMetric } from "./monitoring-types";

export type StaffMember = {
  email: string;
  role: Exclude<Role, "user">;
  status: "active" | "blocked";
  totp: boolean;
  permissions: ("residency.verify" | "residency.assign")[];
};

export type AssignmentCase = {
  case_id: string;
  bin: string | null;
  address: string | null;
  kind: "initial" | "appeal";
  stage: "submitted" | "needs_more" | "approved" | "suspended";
  opened_at: Date;
  age_days: number;
  revision: string;
  assigned: boolean;
  reviewer_email: string | null;
  candidates: { id: string; email: string }[];
};

export type AssignmentEvent = {
  occurred_at: Date;
  action: "assign" | "reassign" | "unassign" | "recuse";
  reason: string;
  case_id: string | null;
  bin: string | null;
  actor_email: string | null;
  reviewer_email: string | null;
  prior_reviewer_email: string | null;
};

let pool: ReturnType<typeof evidencePool> | undefined;
function database() {
  return pool ??= evidencePool(process.env.RENTTRUTH_STAFF_CONSOLE_DATABASE_URL ?? "");
}

export async function loadDistributionMetrics(sessionId: string) {
  return (await database().query<QueueMetric>("SELECT * FROM rt_residency.distribution_metrics($1)", [sessionId])).rows;
}

export async function loadSystemHealth(sessionId: string) {
  return (await database().query<HealthObservation>("SELECT * FROM rt_monitor.snapshot($1)", [sessionId])).rows;
}

export async function loadStaff(sessionId: string, role: string, status: string, page: number) {
  const result = await database().query<StaffMember>(
    "SELECT * FROM rt_access.staff_directory($1,$2,$3,$4)", [sessionId, role, status, page],
  );
  return result.rows;
}

export async function loadAssignmentQueue(sessionId: string, view: string, kind: string, stage: string, page: number) {
  const result = await database().query<AssignmentCase>(
    "SELECT * FROM rt_residency.assignment_queue($1,$2,$3,$4,$5)", [sessionId, view, kind, stage, page],
  );
  return result.rows;
}

export async function loadAssignmentHistory(sessionId: string, action: string, page: number) {
  const result = await database().query<AssignmentEvent>(
    "SELECT * FROM rt_residency.assignment_history($1,$2,$3)", [sessionId, action, page],
  );
  return result.rows;
}

export async function changeAssignment(sessionId: string, target: string, reviewer: string | null, revision: string, reason: string) {
  const result = await database().query<{ action: "assigned" | "reassigned" | "unassigned" }>(
    "SELECT rt_residency.change_web_assignment($1,$2,$3,$4,$5) AS action", [sessionId, target, reviewer, revision, reason],
  );
  return result.rows[0].action;
}
