export const reviewSteps = [
  "Noise and comfort",
  "Apartment and utilities",
  "Building and amenities",
  "Management and written review",
] as const;

// IDs and anchors follow docs/RATING_SYSTEM.md and rt_reviews.indicators.
const indicator = (id: number, step: number, label: string, descriptions: readonly [string, string, string, string, string]) =>
  ({ id, step, label, descriptions });

export const reviewIndicators = [
  indicator(1, 0, "Sound insulation", ["Normal speech is clearly audible through walls", "Household sounds often disturb you", "Ordinary sounds are sometimes audible", "Mostly noticeable when louder than usual", "Ordinary household sounds are barely audible"]),
  indicator(2, 0, "Neighbor noise", ["Often disrupts sleep", "Regularly disrupts rest", "Sometimes disruptive", "Rarely disruptive", "Almost never disruptive"]),
  indicator(3, 0, "Street noise", ["Often disrupts sleep with windows closed", "Regularly disruptive with windows closed", "Disruptive at certain times", "Noticeable only occasionally", "Barely audible with windows closed"]),
  indicator(4, 1, "Apartment finishes", ["Serious defects prevent normal use", "Several noticeable defects", "Minor defects", "Finishes are in good condition", "Careful finish with no noticeable defects"]),
  indicator(5, 1, "Heating", ["Often unavailable on cold days", "Regularly insufficient", "Sometimes unreliable", "Usually steady and comfortable", "Steady and comfortable throughout the season observed"]),
  indicator(6, 1, "Water supply", ["Frequent interruptions", "Regular pressure or hot-water problems", "Periodic interruptions", "Rare, brief interruptions", "Steady pressure and hot water"]),
  indicator(7, 1, "Ventilation", ["Dampness or odors linger for a long time", "Moisture and odors often linger", "Extra airing is sometimes needed", "Air usually clears quickly", "Moisture and odors clear quickly with normal use"]),
  indicator(8, 1, "Pests", ["Persistent problem", "Pests appear regularly", "Several recurring incidents", "One isolated incident", "None observed while living here"]),
  indicator(9, 2, "Elevator reliability", ["Often out of service for long periods", "Regular breakdowns", "Occasional outages", "Rare, brief outages", "No outages observed while using the elevator"]),
  indicator(10, 2, "Common area cleanliness", ["Dirt remains for long periods", "Common areas are often dirty", "Cleanliness varies", "Usually clean", "Consistently clean"]),
  indicator(11, 2, "Trash collection", ["Bins often overflow for long periods", "Bins frequently overflow", "Occasional collection delays", "Rare, brief delays", "Regular collection with no overflow observed"]),
  indicator(12, 2, "Feeling safe", ["Often felt threatened", "Repeated situations caused concern", "Occasional cause for concern", "Usually felt safe", "Consistently felt safe in common areas"]),
  indicator(13, 2, "Building maintenance", ["Major issues remain unresolved for long periods", "Repairs often take a long time", "Some repairs are delayed", "Most work is completed on time", "Repairs are prompt and preventive work is evident"]),
  indicator(14, 3, "Management conduct", ["Rude or hostile", "Often discourteous", "Generally neutral", "Usually respectful", "Consistently respectful and constructive"]),
  indicator(15, 3, "Response to complaints", ["No response", "Responses are late and next steps are unclear", "Response depends on the issue", "Usually prompt, with a plan", "Prompt response, clear deadlines and follow-up"]),
  indicator(16, 2, "Parking", ["Almost impossible to find a spot when needed", "Spots are often unavailable", "Availability varies by time", "Usually possible to find a spot", "A suitable spot is usually available without waiting"]),
];

export type ReviewEditor = {
  body: string;
  scores: (number | null)[];
  version: string | null;
  step: number;
  previous: boolean;
};
