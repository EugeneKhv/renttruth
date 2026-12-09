export const documents = {
  lease: "Lease agreement",
  utility: "Utility bill",
  rent_receipt: "Rent payment receipt",
  management_letter: "Official property management letter",
  other_official: "Other official correspondence (manual review)",
} as const;

export const connections = {
  named_document: "The named record links to an account I control with the issuer",
  independent_record: "A second independent record connects my name to this document",
  authorized_confirmation: "I can provide confirmation from an authorized source with my consent",
} as const;

export const reasons: Record<string, string> = {
  confirmed: "The evidence establishes your connection to the building.",
  unreadable: "The evidence is incomplete or hard to read. Provide a clear copy of the required sections.",
  identity_link: "The evidence does not establish that the named resident is you. Provide an independent record that connects you to the document.",
  address_mismatch: "The evidence does not establish residence at the selected building.",
  dates: "The evidence does not establish the relevant dates of residence.",
  insufficient: "The records do not provide enough information to confirm residence.",
  authenticity: "The records could not be independently confirmed. Provide another suitable document.",
  recovery: "Verification records were recovered without their documents. Additional evidence or an independent review is needed.",
};

export const stages: Record<string, string> = {
  draft: "Draft", submitted: "Under review", needs_more: "More evidence requested",
  approved: "Verified", refused: "Declined", suspended: "Suspended", revoked: "Revoked",
};

export type Verification = {
  id: string;
  bin: string | null;
  stage: string;
  kind: string;
  resident_kind: string;
  departure: string | null;
  document_kind: keyof typeof documents;
  linkage: keyof typeof connections;
  reason: string | null;
  can_appeal?: boolean;
  documents: { id: string; mediaType: string }[];
};
