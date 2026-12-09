export const complaintCategories = [
  ["privacy", "Personal information"],
  ["threats", "Threats or safety concerns"],
  ["spam", "Spam"],
  ["inaccurate", "Inaccurate information"],
  ["conflict_of_interest", "Conflict of interest"],
  ["other", "Other policy concern"],
] as const;

export const caseInput = "mt-1 block min-h-11 w-full rounded-lg border border-line bg-white px-3 py-2";

export const caseReasons: Record<string, string> = {
  policy_checked: "A policy review found that this content may be published.",
  policy_applies: "The original decision stands because the content still violates the review policy.",
  insufficient_evidence: "The information available did not establish grounds to change the decision.",
  no_violation: "The review found no policy violation.",
};

type CaseStatus = { building: string | null; status: string; reason: string | null };
export type MyCasework = {
  appealable: string[];
  appeals: CaseStatus[];
  authorities: (CaseStatus & { organization: string })[];
  responses: (CaseStatus & { text: string })[];
};
export type CaseItem = {
  id: string;
  building: string;
  status: string | null;
  reason?: string | null;
  decided_at?: string;
  original_reason?: string;
  applicant_email?: string;
  organization?: string;
  category?: string;
  text?: string;
  review_text?: string;
  statement?: string;
  response?: boolean;
  history?: { status: string; at: string }[];
};
