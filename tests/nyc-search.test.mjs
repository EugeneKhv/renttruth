import assert from "node:assert/strict";
import test from "node:test";
import { binId, confirmedFootprint, fetchCityJson, normalizeAddress, padMatches } from "../src/lib/nyc-search.ts";

function feature(number, street, borough, postal, bin, bbl) {
  return { properties: {
    source: "nycpad", housenumber: number, street, name: `${number} ${street}`,
    borough, postalcode: postal, match_type: "fallback", addendum: { pad: { bin, bbl } },
  } };
}

function searchResponse(street, features, place) {
  return { geocoding: { query: { parsed_text: { street, locality: place } } }, features };
}

test("rejects generic, temporary and dummy BINs", () => {
  for (const bin of ["1000000", "2800001", "3912345", "0000000", "7123456", "", undefined]) {
    assert.equal(binId(bin), null);
  }
  assert.equal(binId(1069344), "1069344");
});

test("retains Queens house-number hyphens and removes an apartment suffix", () => {
  assert.equal(normalizeAddress("  37-12   28th Avenue Apt 3B, Queens "), "37-12 28th Avenue, Queens");
  assert.equal(normalizeAddress("Broadway"), null);
});

test("accepts PAD aliases but excludes different streets and house numbers", () => {
  const features = [
    feature("120", "B'WAY", "Manhattan", "10271", "1001026", "1000477501"),
    feature("120", "WEST BROADWAY", "Manhattan", "10013", "1077397", "1001440001"),
    feature("122", "BROADWAY", "Manhattan", "10271", "1001026", "1000477501"),
  ];
  assert.deepEqual(padMatches(searchResponse("Broadway", features), "120 Broadway").map(({bin}) => bin), ["1001026"]);
});

test("keeps distinct buildings even when they share a BBL; exact borough or ZIP narrows matches", () => {
  const features = [
    feature("100", "BROADWAY", "Manhattan", "10005", "1001024", "1000460003"),
    feature("100", "BROADWAY", "Brooklyn", "11249", "3324734", "3021310001"),
    feature("100", "BROADWAY", "Brooklyn", "11249", "3324735", "3021310001"),
  ];
  assert.equal(padMatches(searchResponse("Broadway", features), "100 Broadway").length, 3);
  assert.equal(padMatches(searchResponse("Broadway", features, "Manhattan"), "100 Broadway Manhattan").length, 1);
  assert.equal(padMatches(searchResponse("Broadway", features), "100 Broadway 11249").length, 2);
});

test("accepts condo billing BBL, rejects conflicting evidence and nonunique footprints", () => {
  const row = { bin: "1069344", base_bbl: "1008980027", mappluto_bbl: "1008987501" };
  assert.equal(confirmedFootprint("1069344", [row], "1008987501").baseBbl, "1008980027");
  assert.equal(confirmedFootprint("1069344", [row], "1008981234"), null);
  assert.equal(confirmedFootprint("1069344", [row, row]), null);
  assert.equal(confirmedFootprint("1069344", []), null);
});

test("separates empty GeoSearch results from API failures", () => {
  assert.deepEqual(padMatches({ features: [] }, "100 Broadway"), []);
  assert.throws(() => padMatches({ message: "Unavailable" }, "100 Broadway"), { kind: "unavailable" });
  assert.throws(() => padMatches({ geocoding: { errors: ["Internal error"] }, features: [] }, "100 Broadway"), { kind: "unavailable" });
});

test("handles rate limiting, invalid JSON, network failures and abort timeouts", async () => {
  const url = new URL("https://example.test/");
  await assert.rejects(fetchCityJson(url, async () => new Response(null, { status: 429 })), { kind: "unavailable" });
  await assert.rejects(fetchCityJson(url, async () => new Response("invalid")), { kind: "unavailable" });
  await assert.rejects(fetchCityJson(url, async () => { throw new Error("offline"); }), { kind: "unavailable" });
  await assert.rejects(fetchCityJson(url, async (_url, { signal }) => {
    await new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("No timeout")), 500);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  }, 10), { kind: "timeout" });
});
