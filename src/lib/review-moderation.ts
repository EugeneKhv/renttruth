export const moderationReasons: Record<string, string> = {
  privacy: "Remove details that could identify a person, such as names, apartment numbers, contact information or exact dates.",
  threats: "Remove threats or language that encourages harm. Describe what happened without threatening anyone.",
  abuse: "Remove personal insults or harassment. Focus on conduct and your experience.",
  spam: "Remove advertising, unrelated links or repetitive material. Keep the review about living in the building.",
  conflict_of_interest: "The review raises a conflict-of-interest concern. Describe your own experience as a resident and remove statements made on someone else's behalf.",
  coordination: "The review raises a concern about duplicate or coordinated submissions. Use your own words and describe your own experience.",
  policy_checked: "The review was approved after a policy check.",
  author_request: "You withdrew this review.",
};

export const moderationStatuses: Record<string, string> = {
  pending: "Awaiting moderation", approved: "Approved", changes_requested: "Changes requested",
  rejected: "Rejected", suspended: "Publication suspended", withdrawn: "Withdrawn",
};

export type ModerationItem = {
  revision_id: string;
  review_id: string;
  revision_number: number;
  submitted_at: string;
  body: string;
  bin: string | null;
  address: string | null;
  published: boolean;
  status: string;
  scores: (number | null)[];
  rating_admitted: boolean;
};

export type ModerationEvent = {
  event_id: string;
  action: string;
  reason_code: string;
  decided_at: string;
  staff_id: string | null;
  revision_number: number;
};

export type MyReview = {
  id: string;
  bin: string | null;
  revision_id: string;
  revision_number: number;
  status: string;
  published: boolean;
  reason: string | null;
  can_withdraw: boolean;
};
