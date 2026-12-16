// Plain-language labels of the stage 4 block categories (ids come from the server adapters).
export const nyc311Labels: Record<string, { label: string; hint: string }> = {
  noise: { label: "Noise", hint: "Residential, street, vehicle and other noise requests" },
  heat: { label: "Heat and hot water", hint: "Handled by HPD" },
  water_supply: { label: "Water supply and quality", hint: "Handled by DEP" },
  plumbing: { label: "Plumbing and water leaks", hint: "Handled by HPD" },
  unsanitary: { label: "Unsanitary conditions", hint: "Handled by HPD" },
  garbage: { label: "Garbage and dirty conditions", hint: "Handled by DSNY" },
  rodents: { label: "Rodents", hint: "Handled by DOHMH" },
  other_housing: { label: "Other housing problems", hint: "Other HPD requests: paint, doors, windows, electric and more" },
  dob_requests: { label: "Construction and building use", hint: "Requests passed to DOB" },
  other: { label: "Other", hint: "" },
};

export const rodentResultLabels: Record<string, string> = {
  passed: "Passed inspection",
  active_signs: "Failed: active rat signs",
  active_signs_and_other: "Failed: active rat signs and another reason",
  failed_other: "Failed for another reason",
  bait_applied: "Bait applied (treatment)",
  monitoring: "Monitoring visit",
  cleanup_done: "Cleanup done",
  stoppage_done: "Stoppage done",
  other: "Another result",
};

export const vacateScopeLabels = { entire_building: "Entire building", partial: "Part of the building", other: "Scope not recognized" } as const;

export const crimeLabels: Record<string, { label: string; hint: string }> = {
  assault: { label: "Assault", hint: "Felony assault and assault-related offenses (NYPD codes 106, 344)" },
  robbery: { label: "Robbery", hint: "Taking property by force or threat (code 105)" },
  burglary: { label: "Burglary", hint: "Unlawful entry to commit a crime (code 107)" },
  larceny: { label: "Larceny", hint: "Grand and petit larceny, theft without force (codes 109, 341)" },
  motor_vehicle_theft: { label: "Motor vehicle theft", hint: "Grand larceny of a motor vehicle (code 110)" },
};

/** Titles of the place lists of the "Neighborhood & Amenities" blocks (ids come from the server adapters). */
export const amenityGroupLabels: Record<string, string> = {
  subway: "Subway stations",
  bus: "Bus stops",
  street_meters: "Metered street parking",
  municipal_facilities: "Municipal parking facilities with meters",
  schools: "Nearest schools",
  childcare: "Day care and pre-K programs",
  highways: "Highways",
  rail: "Railways",
  fire_stations: "Fire stations",
  cemeteries: "Cemeteries",
  industrial: "Industrial lots",
  food_stores: "Nearest licensed food stores",
  hospitals: "Hospitals",
  clinics: "Clinics and treatment centers",
  parks: "Parks",
  playgrounds: "Playgrounds",
  sports: "Athletic facilities by sport",
  libraries: "Public libraries",
};
