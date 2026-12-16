// Wording for HPD codes. Safe for client components.

export const openStatusLabels: Record<string, string> = {
  awaiting: "Open, awaiting correction or reinspection",
  certified: "Owner certified a correction; not yet closed by HPD",
  not_accepted: "Owner certification or documents late or not accepted",
  lead_accepted: "Lead paint documents accepted; still open",
  false_certification: "Reinspection found a false certification",
  not_complied: "Reinspection found the condition still present",
  observed_corrected: "HPD observed it corrected; paperwork pending",
  no_access: "HPD could not get access to reinspect",
  partial_access: "Partly complied; HPD had no access to the rest",
  postponed: "Correction deadline postponed",
  reopened: "Reopened",
  informational: "Information notice sent",
  unknown: "Status not recognized",
};


/** Ids produced by the complaint query; see hpd-complaints.ts for the HPD values behind each. */
export const complaintCategoryLabels: Record<string, string> = {
  heat: "Heat and hot water",
  plumbing: "Plumbing and water leaks",
  rodents: "Mice and rats",
  pests: "Cockroaches and other pests",
  mold: "Mold and damp spots",
  electric: "Electricity",
  elevator: "Elevators",
  structure: "Walls, ceilings, floors, doors and windows",
  sanitation: "Other unsanitary conditions",
  appliance: "Appliances",
  safety: "Safety devices and egress",
  outside: "Building exterior",
  general: "General (HPD category)",
  unrecognized: "Other or not recognized",
};
