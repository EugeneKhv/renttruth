import { unstable_cache } from "next/cache";
import {
  binId, boroughName, CityDataError, confirmedFootprint, fetchCityJson, formatAddress,
  object, padMatches, text, type BuildingMatch, type SearchResult,
} from "./nyc-search";

export const citySources = {
  pad: "https://data.cityofnewyork.us/d/bc8t-ecyu",
  geosearch: "https://geosearch.planninglabs.nyc/",
  footprints: "https://data.cityofnewyork.us/d/u9wf-3gbt",
  addresses: "https://data.cityofnewyork.us/d/uf93-f8nk",
  housing: "https://data.cityofnewyork.us/d/tesw-yqqr",
};

const oneDay = 24 * 60 * 60;

async function getRows(dataset: string, bin: string, fields: string, limit: number) {
  const url = new URL(`https://data.cityofnewyork.us/resource/${dataset}.json`);
  url.search = new URLSearchParams({ bin, $select: fields, $limit: String(limit), $order: ":id" }).toString();
  const rows = await fetchCityJson(url);
  if (!Array.isArray(rows) || rows.some((row) => binId(object(row).bin) !== bin)) {
    throw new CityDataError("unavailable");
  }
  return { rows: rows.map(object), retrievedAt: new Date().toISOString() };
}

const footprints = unstable_cache(
  (bin: string) => getRows("u9wf-3gbt", bin, "bin,base_bbl,mappluto_bbl,construction_year,height_roof,the_geom", 2),
  ["nyc-building-footprints-v1"], { revalidate: oneDay },
);

const addressPoints = unstable_cache(
  (bin: string) => getRows("uf93-f8nk", bin, "bin,house_number,house_number_suffix,full_street_name,zipcode", 20),
  ["nyc-address-points-v1"], { revalidate: oneDay },
);

const housingRegistrations = unstable_cache(
  (bin: string) => getRows("tesw-yqqr", bin, "bin,housenumber,streetname,zip", 10),
  ["nyc-hpd-registrations-v1"], { revalidate: oneDay },
);

function geoUrl(operation: "search" | "reverse", params: Record<string, string>) {
  const url = new URL(`https://geosearch.planninglabs.nyc/v2/${operation}`);
  url.search = new URLSearchParams({ ...params, private: "true" }).toString();
  return url;
}

export async function searchBuildings(address: string): Promise<SearchResult> {
  const payload = await fetchCityJson(geoUrl("search", { text: address, size: "20" }));
  const candidates = padMatches(payload, address);
  if (!candidates.length) return { kind: "empty", matches: [] };

  const bins = [...new Set(candidates.flatMap(({ bin }) => bin ? [bin] : []))].slice(0, 6);
  const checks = await Promise.allSettled(bins.map(async (bin): Promise<BuildingMatch | null> => {
    const [footprint, registration] = await Promise.all([
      footprints(bin),
      housingRegistrations(bin).catch(() => null),
    ]);
    const candidate = candidates.find((entry) =>
      entry.bin === bin && confirmedFootprint(bin, footprint.rows, entry.bbl));
    return candidate ? {
      bin, address: candidate.address,
      housing: registration?.rows.length ? "registered" : "unknown",
    } : null;
  }));

  const matches = checks.flatMap((check) => check.status === "fulfilled" && check.value ? [check.value] : []);
  const failure = checks.find((check) => check.status === "rejected");
  if (!matches.length && failure?.status === "rejected") throw failure.reason;

  return {
    kind: matches.length ? "matches" : "unverified",
    matches,
    incomplete: Boolean(failure) || matches.length !== bins.length ||
      candidates.some(({ bin }) => !bin) || candidates.some(({ bin }) => bin && !bins.includes(bin)),
  };
}

const reversePad = unstable_cache(async (bin: string, longitude: number, latitude: number) => {
  const payload = object(await fetchCityJson(geoUrl("reverse", {
    "point.lon": String(longitude), "point.lat": String(latitude), size: "20",
  })));
  if (!Array.isArray(payload.features)) throw new CityDataError("unavailable");
  const addresses = payload.features.flatMap((feature: unknown) => {
    const p = object(object(feature).properties);
    if (p.source !== "nycpad" || binId(object(object(p.addendum).pad).bin) !== bin ||
      !text(p.housenumber) || !text(p.street)) return [];
    return [formatAddress(`${text(p.housenumber)} ${text(p.street)}`, boroughName(bin), text(p.postalcode))];
  });
  return { addresses, retrievedAt: new Date().toISOString() };
}, ["nyc-pad-reverse-v1"], { revalidate: oneDay });

export async function getBuilding(bin: string) {
  const footprint = await footprints(bin);
  if (!footprint.rows.length) return null;
  const confirmed = confirmedFootprint(bin, footprint.rows);
  if (!confirmed) return { kind: "unverified" } as const;
  const [points, registration] = await Promise.all([
    addressPoints(bin).catch(() => null),
    housingRegistrations(bin).catch(() => null),
  ]);

  const pointAddresses = points?.rows.flatMap((row) => {
    const house = text(row.house_number);
    const street = text(row.full_street_name);
    return house && street ? [formatAddress(`${house}${text(row.house_number_suffix)} ${street}`, boroughName(bin), text(row.zipcode))] : [];
  }) ?? [];
  const hpdAddresses = registration?.rows.flatMap((row) => {
    const house = text(row.housenumber);
    const street = text(row.streetname);
    return house && street ? [formatAddress(`${house} ${street}`, boroughName(bin), text(row.zip))] : [];
  }) ?? [];

  const coordinates = object(confirmed.row.the_geom).coordinates;
  const pad = !pointAddresses.length && !hpdAddresses.length && Array.isArray(coordinates) &&
    typeof coordinates[0] === "number" && typeof coordinates[1] === "number"
    ? await reversePad(bin, coordinates[0], coordinates[1]).catch(() => null) : null;
  const addresses = [...new Set([...hpdAddresses, ...pointAddresses, ...(pad?.addresses ?? [])])];

  return {
    kind: "building",
    addresses,
    baseBbl: confirmed.baseBbl,
    mapPlutoBbl: confirmed.mapPlutoBbl,
    year: /^[1-9]\d{3}$/.test(text(confirmed.row.construction_year)) ? text(confirmed.row.construction_year) : null,
    roofHeight: Number(confirmed.row.height_roof) > 0 ? text(confirmed.row.height_roof) : null,
    registered: Boolean(registration?.rows.length),
    sources: [
      { label: "NYC Building Footprints (centroid layer)", url: citySources.footprints, retrievedAt: footprint.retrievedAt },
      ...(points ? [{ label: "NYC AddressPoint", url: citySources.addresses, retrievedAt: points.retrievedAt }] : []),
      ...(registration ? [{ label: "HPD Multiple Dwelling Registrations", url: citySources.housing, retrievedAt: registration.retrievedAt }] : []),
      ...(pad ? [{ label: "NYC Property Address Directory via GeoSearch", url: citySources.pad, retrievedAt: pad.retrievedAt }] : []),
    ],
  } as const;
}
