// Stage 8.1 audit, privacy: (1) scan the PUBLIC answers of all city blocks of 30 real buildings for personal data
// (e-mails, phone numbers, and any name/e-mail/phone of the HPD registration contacts, PLUTO owner, DOB owner fields of that building);
// (2) how often does a managing-agent "business name" shown by building-registration look like a person's name.
// Prints counts only, never a real name.
const root = new URL("../../src/lib/server/city-data/", import.meta.url);
const load = name => import(new URL(name, root).href);
const { createGateway } = await load("gateway.ts");
const { createBlockRegistry } = await load("registry.ts");
const { createBlockService } = await load("service.ts");
const { createCache } = await load("cache.ts");

async function soda(dataset, params) {
  const url = new URL(`https://data.cityofnewyork.us/resource/${dataset}.json`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  for (let i = 0; i < 3; i += 1) { const r = await fetch(url, { signal: AbortSignal.timeout(60_000) }); if (r.ok) return r.json(); await new Promise(x => setTimeout(x, 3000)); }
  throw new Error("soda failed");
}
const N = Number(process.env.N ?? 30);
const points = [];
for (let i = 0; i < N; i += 1) {
  const [reg] = await soda("tesw-yqqr", { $where: `boroid=${(i % 5) + 1} AND lastregistrationdate>'2025-06-01' AND bin>0`, $order: ":id", $limit: "1", $offset: String(300 + i * 29) });
  const bbl = `${reg.boroid}${String(reg.block).padStart(5, "0")}${String(reg.lot).padStart(4, "0")}`;
  const [row] = await soda("64uk-42ks", { $select: "latitude,longitude,ownername", $where: `bbl='${bbl}'` });
  points.push({ bin: String(reg.bin), bbl, regId: reg.registrationid, latitude: Number(row.latitude), longitude: Number(row.longitude), owner: row.ownername ?? "" });
}
const gateway = createGateway({});
const byBin = new Map(points.map(p => [p.bin, p]));
const service = createBlockService({
  blocks: createBlockRegistry({ gateway }), cache: createCache(), cacheAllowed: () => false,
  loadContext: async bin => ({ bin, baseBbl: byBin.get(bin).bbl, mapPlutoBbl: byBin.get(bin).bbl, coordinates: { latitude: byBin.get(bin).latitude, longitude: byBin.get(bin).longitude }, address: null }),
  crawl: { buildingsPerClient: 10_000, buildingsTotal: 100_000 }, clientConcurrency: 3,
});
const blocks = [...createBlockRegistry({ gateway }).keys()];
const emailRe = /[\w.+-]+@[\w-]+\.[\w.-]+/, phoneRe = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;
const tokens = text => String(text ?? "").toUpperCase().split(/[^A-Z]+/).filter(t => t.length >= 4);
const corporate = /\b(LLC|L\.L\.C|INC|CORP|CORPORATION|CO|COMPANY|LP|LLP|LTD|REALTY|MANAGEMENT|MGMT|GROUP|PROPERTIES|PROPERTY|ASSOCIATES|ASSOC|HOLDINGS|ENTERPRISES|PARTNERS|SERVICES|CAPITAL|EQUITIES|ESTATE|REAL|DEVELOPMENT|INVESTORS|TRUST|HOUSING|REALTORS|BROKERS|PARTNERSHIP|AGENCY|MGT|BUILDERS|CONSULTING|FUND|BUREAU|ASSN|ASSOCIATION|ORG|NYC|NY)\b/i;
let sweeps = 0, leaks = [];
const shownAgents = [];
for (const point of points) {
  const contacts = point.regId ? await soda("feu5-w2e2", { $select: "type,corporationname,firstname,lastname,businesshousenumber,businessstreetname", $where: `registrationid='${point.regId}'`, $limit: "200" }) : [];
  const secrets = new Set(), kind = new Map();
  for (const c of contacts) { if (c.firstname && c.lastname) { for (const t of [...tokens(c.firstname), ...tokens(c.lastname)]) { secrets.add(t); kind.set(t, "individual-contact"); } } if (c.type !== "Agent" || !c.corporationname) for (const t of tokens(c.corporationname)) { secrets.add(t); if (!kind.has(t)) kind.set(t, `corp-${c.type}`); } }
  for (const t of tokens(point.owner)) { secrets.add(t); if (!kind.has(t)) kind.set(t, "pluto-owner"); }
  const agentNames = new Set(contacts.filter(c => c.type === "Agent" && c.corporationname).map(c => String(c.corporationname).toUpperCase()));
  agentNames.forEach(n => tokens(n).forEach(t => secrets.delete(t)));
  const out = {};
  for (const block of blocks) { const a = await service.getBlock({ bin: point.bin, block, mode: "load", client: "privacy" }); out[block] = a.envelope ?? a; }
  const text = JSON.stringify(out);
  sweeps += 1;
  if (emailRe.test(text)) leaks.push({ bin: "x", kind: "email" });
  if (phoneRe.test(text)) leaks.push({ bin: "x", kind: "phone", sample: text.match(phoneRe)[0].replace(/\d/g, "9") });
  const upper = text.toUpperCase();
  for (const t of secrets) if (new RegExp(`\\b${t}\\b`).test(upper)) { const blocksHit = blocks.filter(b => new RegExp(`\\b${t}\\b`).test(JSON.stringify(out[b]).toUpperCase())); leaks.push({ source: kind.get(t), token: kind.get(t) === "individual-contact" ? `(${t.length} letters)` : t, blocks: blocksHit }); }
  const reg = out["building-registration"];
  const flat = JSON.stringify(reg);
  for (const n of agentNames) if (flat.toUpperCase().includes(n)) shownAgents.push(n);
}
console.log(JSON.stringify({ buildings: sweeps, blocks: blocks.length, leaks }));

// (2) Name-risk statistics over a larger sample of exactly the rows the block would show (Agent, business name only).
const rows = [];
for (let o = 0; o < 5; o += 1) rows.push(...await soda("feu5-w2e2", { $select: "registrationid,corporationname", $where: "type='Agent' AND corporationname IS NOT NULL AND firstname IS NULL AND lastname IS NULL", $order: ":id", $limit: "2000", $offset: String(o * 20_000 + 1000) }));
const names = [...new Set(rows.map(r => String(r.corporationname).trim().toUpperCase()))];
const noDesignator = names.filter(n => !corporate.test(n));
// Looks like "FIRST LAST" / "LAST, FIRST": two or three alphabetic words, none a business word.
const personLike = noDesignator.filter(n => /^[A-Z][A-Z'.-]+(,)?(\s+[A-Z]\.?)?\s+[A-Z][A-Z'.-]+$/.test(n));
// Also: do those names equal an individual contact on the same registration? (the strongest sign it is a private person)
let sameAsIndividual = 0, checked = 0;
const sample = rows.filter(r => personLike.includes(String(r.corporationname).trim().toUpperCase())).slice(0, 150);
for (let i = 0; i < sample.length; i += 25) {
  const ids = sample.slice(i, i + 25).map(r => `'${r.registrationid}'`).join(",");
  const people = await soda("feu5-w2e2", { $select: "registrationid,firstname,lastname", $where: `registrationid in(${ids}) AND firstname IS NOT NULL AND lastname IS NOT NULL`, $limit: "2000" });
  for (const r of sample.slice(i, i + 25)) { checked += 1; const n = String(r.corporationname).toUpperCase(); if (people.some(p => p.registrationid === r.registrationid && n.includes(String(p.lastname).toUpperCase()) && n.includes(String(p.firstname).toUpperCase()))) sameAsIndividual += 1; }
}
console.log(JSON.stringify({ rowsSampled: rows.length, distinctNames: names.length, withoutCorporateWord: noDesignator.length, shareWithout: +(noDesignator.length / names.length).toFixed(3), looksLikeTwoWordPersonName: personLike.length, sharePersonLike: +(personLike.length / names.length).toFixed(4), personLikeChecked: checked, personLikeEqualToIndividualContactOfSameRegistration: sameAsIndividual }));
