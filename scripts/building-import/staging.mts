import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { bblId, binId } from "../../src/lib/nyc-search.ts";
import { addressFields, checkRowCount, csv, footprintFields, lotFields, padFiles, type manifest, type Row } from "./input.mts";

type Inputs = Awaited<ReturnType<typeof manifest>>;
type Footprint = {
  row_number: number; bin: string; doitt: string; base: string | null; map: string | null;
  edited: string | null; lon: number | null; lat: number | null;
};
export type AddressOrigin = { recordNumber: number; endLine: number; padVersion: string; sha256: string };
export type Address = {
  borough: number; house: string; street: string; zip: string | null; ordinary: boolean; bblVerified: boolean;
  origins: AddressOrigin[];
};
export type Candidate = Footprint & {
  point: Footprint | null;
  addresses: Address[];
  qualityIssues: Array<{ source: string; reason: string; row_number: number | null }>;
};
type Issue = { source: string; reason: string; row_number?: number; bin?: string; detail?: object };

function lot(borough: string, block: string, lotNumber: string) {
  return /^[1-5]$/.test(borough) && /^\d{1,5}$/.test(block) && /^\d{1,4}$/.test(lotNumber)
    ? bblId(borough + block.padStart(5, "0") + lotNumber.padStart(4, "0")) : null;
}

function coordinates(value: string): [number, number] | null {
  const point = /^POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)$/i.exec(value.trim());
  if (!point) return null;
  const [lon, lat] = [Number(point[1]), Number(point[2])];
  return lon >= -74.27 && lon <= -73.67 && lat >= 40.47 && lat <= 40.94 ? [lon, lat] : null;
}

function timestamp(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const date = new Date(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : value + "Z");
  return Number.isFinite(+date) ? date.toISOString() : null;
}

function compatible(left: string | null, right: string | null) {
  return !left || !right || left === right;
}

export class Staging {
  readonly db: DatabaseSync;
  private readonly insertIssue: StatementSync;

  constructor(path: string) {
    // Never reopen a previous run, even if the caller reuses its path.
    const onDisk = path !== ":memory:";
    if (onDisk) closeSync(openSync(path, "wx"));
    this.db = new DatabaseSync(path);
    try {
      if (onDisk) {
        const mode = this.db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
        this.db.exec("PRAGMA synchronous = NORMAL");
        const synchronous = this.db.prepare("PRAGMA synchronous").get()?.synchronous;
        if (mode !== "wal" || synchronous !== 1) {
          throw new Error(`Could not configure SQLite staging WAL/NORMAL: ${path}`);
        }
      }
      this.db.exec(`
        CREATE TABLE building(row_number INTEGER, bin TEXT, doitt TEXT, base TEXT, map TEXT, edited TEXT, lon REAL, lat REAL);
        CREATE TABLE points AS SELECT * FROM building WHERE 0;
        CREATE TABLE lots(bbl TEXT, billing TEXT);
        CREATE TABLE addresses(row_number INTEGER, bin TEXT, bbl TEXT, borough INTEGER, house TEXT, street TEXT,
          zip TEXT, ordinary INTEGER, end_line INTEGER, pad_version TEXT, sha256 TEXT);
        CREATE TABLE issues(source TEXT, reason TEXT, row_number INTEGER, bin TEXT, detail TEXT);
      `);
      this.insertIssue = this.db.prepare("INSERT INTO issues VALUES (?, ?, ?, ?, ?)");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  issue({ source, reason, row_number, bin, detail }: Issue) {
    this.insertIssue.run(source, reason, row_number ?? null, bin ?? null, detail ? JSON.stringify(detail) : null);
  }

  async load(inputs: Inputs) {
    const db = this.db;
    db.exec("BEGIN");
    try {
      async function loadFootprints(stage: Staging, key: "building" | "points") {
        const source = inputs[key];
        const insert = db.prepare(`INSERT INTO ${key} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        const fields = key === "points" ? [...footprintFields, "the_geom"] : footprintFields;
        const count = await csv(createReadStream(source.path), fields, (row, row_number) => {
          const bin = binId(row.bin);
          const doitt = row.doitt_id.trim();
          if (!bin || !/^[1-9]\d*$/.test(doitt)) {
            stage.issue({ source: key, reason: !bin ? "invalid_bin" : "invalid_doitt_id", row_number,
              bin: bin ?? undefined, detail: { bin: row.bin, doitt } });
            // Keep malformed identities with valid keys visible to the ambiguity checks.
          }
          const bbl = (value: string, field: string) => {
            const normalized = bblId(value);
            if (value.trim() && (!normalized || (bin && normalized[0] !== bin[0]))) {
              stage.issue({ source: key, reason: "invalid_bbl", row_number, bin: bin ?? undefined, detail: { field, value } });
              return null;
            }
            return normalized;
          };
          const point = key === "points" ? coordinates(row.the_geom) : null;
          if (key === "points" && !point) stage.issue({ source: key, reason: "invalid_point", row_number, bin: bin ?? undefined });
          insert.run(row_number, bin, /^[1-9]\d*$/.test(doitt) ? doitt : null,
            bbl(row.base_bbl, "base_bbl"), bbl(row.mappluto_bbl, "mappluto_bbl"),
            timestamp(row.last_edited_date.trim()), point?.[0] ?? null, point?.[1] ?? null);
        }, { hash: source.sha256, bytes: source.bytes });
        checkRowCount(key, count, inputs.expected[key]);
        return count;
      }
      const counts = { building: await loadFootprints(this, "building"), points: await loadFootprints(this, "points"), adr: 0, bbl: 0 };
      const insertLot = db.prepare("INSERT INTO lots VALUES (?, ?)");
      const insertAddress = db.prepare("INSERT INTO addresses VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      let fingerprintFields: string[] | undefined;
      await padFiles(inputs.pad, async (name, stream) => {
        if (name === "bobabbl.txt") {
          counts.bbl = await csv(stream, lotFields, (row, row_number) => {
            const key = lot(row.boro.trim(), row.block.trim(), row.lot.trim());
            if (!key) this.issue({ source: "bbl", reason: "invalid_bbl", row_number });
            else if (row.condoflag.trim() === "C") {
              const billing = lot(row.billboro.trim(), row.billblock.trim(), row.billlot.trim());
              if (billing && key[0] === billing[0]) insertLot.run(key, billing);
              else this.issue({ source: "bbl", reason: "invalid_condo_billing_bbl", row_number });
            }
          }, { ascii: true });
          checkRowCount(name, counts.bbl, inputs.expected.bbl);
        } else {
          counts.adr = await csv(stream, addressFields, (row, row_number, endLine) => {
            const normalized = address(row);
            if (normalized.reason !== undefined) {
              this.issue({ source: "adr", reason: normalized.reason, row_number, bin: binId(row.bin) ?? undefined });
              return;
            }
            const { bin, bbl, borough, house, street, zip, ordinary } = normalized;
            if (!bbl) this.issue({ source: "adr", reason: "missing_or_invalid_bbl", row_number, bin });
            if (row.zipcode.trim() && !zip) this.issue({ source: "adr", reason: "invalid_zip", row_number, bin });
            fingerprintFields ??= Object.keys(row).sort();
            const sha256 = createHash("sha256")
              .update(JSON.stringify(fingerprintFields.map(field => [field, row[field]]))).digest("hex");
            insertAddress.run(row_number, bin, bbl, borough, house, street, zip, Number(ordinary),
              endLine, inputs.padVersion, sha256);
          }, { ascii: true });
          checkRowCount(name, counts.adr, inputs.expected.adr);
        }
      });
      db.exec(`
        CREATE INDEX building_bin ON building(bin);
        CREATE INDEX building_doitt ON building(doitt);
        CREATE INDEX points_doitt ON points(doitt);
        CREATE INDEX addresses_bin ON addresses(bin);
        CREATE INDEX issues_bin_source_reason_row ON issues(bin, source, reason, row_number);
        CREATE INDEX lots_bbl ON lots(bbl);
        CREATE TABLE eligible AS
          SELECT building.* FROM building
          JOIN (SELECT bin FROM building WHERE bin IS NOT NULL GROUP BY bin HAVING count(*) = 1) bins USING(bin)
          JOIN (SELECT doitt FROM building WHERE doitt IS NOT NULL GROUP BY doitt HAVING count(*) = 1) ids USING(doitt);
        CREATE UNIQUE INDEX eligible_bin ON eligible(bin);
        CREATE TABLE lot_billing AS SELECT bbl,
          CASE WHEN count(DISTINCT billing) = 1 THEN min(billing) END billing FROM lots GROUP BY bbl;
        CREATE UNIQUE INDEX lot_billing_bbl ON lot_billing(bbl);
        CREATE VIEW address_matches AS
          SELECT a.*, e.base, e.map, l.billing,
            (a.bbl IS NULL OR (e.base IS NULL AND e.map IS NULL) OR a.bbl IS e.base OR a.bbl IS e.map
              OR (e.map IS NOT NULL AND l.billing IS e.map)) accepted,
            (a.bbl IS NOT NULL AND (a.bbl IS e.base OR a.bbl IS e.map
              OR (e.map IS NOT NULL AND l.billing IS e.map))) corroborated
          FROM addresses a JOIN eligible e ON e.bin = a.bin LEFT JOIN lot_billing l ON l.bbl = a.bbl;
        INSERT INTO issues
          SELECT 'building', 'conflicting_bin', row_number, bin, json_object('doitt', doitt)
          FROM building WHERE bin IN (SELECT bin FROM building GROUP BY bin HAVING count(*) > 1);
        INSERT INTO issues
          SELECT 'building', 'duplicate_doitt_id', row_number, bin, json_object('doitt', doitt)
          FROM building WHERE doitt IN (SELECT doitt FROM building GROUP BY doitt HAVING count(*) > 1);
        INSERT INTO issues
          SELECT 'adr', 'no_eligible_building', a.row_number, a.bin, json_object('bbl', a.bbl)
          FROM addresses a WHERE NOT EXISTS (SELECT 1 FROM eligible e WHERE e.bin = a.bin);
        COMMIT;
      `);
      return counts;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  pilotBins() {
    const query = this.db.prepare("SELECT bin FROM eligible WHERE bin >= ? AND bin < ? ORDER BY bin LIMIT 20");
    const boroughs = [1, 2, 3, 4, 5].map(borough => ({
      borough,
      bins: query.all(String(borough), String(borough + 1)).map(row => row.bin as string),
    }));
    return boroughs;
  }

  eligibleCount() {
    return Number(this.db.prepare("SELECT count(*) AS count FROM eligible").get()?.count);
  }

  addressCoverage() {
    return this.db.prepare(`
      WITH coverage AS (
        SELECT substr(e.bin, 1, 1) borough,
          EXISTS(SELECT 1 FROM address_matches a WHERE a.bin = e.bin AND a.accepted) has_address
        FROM eligible e
      )
      SELECT borough, count(*) buildings, sum(has_address) with_address,
        count(*) - sum(has_address) without_address FROM coverage GROUP BY borough ORDER BY borough
    `).all();
  }

  *candidates(pilot: string[] | null): Generator<Candidate> {
    const query = this.db.prepare(pilot
      ? `SELECT * FROM eligible WHERE bin IN (${pilot.map(() => "?").join(",")}) ORDER BY bin`
      : "SELECT * FROM eligible ORDER BY bin");
    const pointQuery = this.db.prepare("SELECT * FROM points WHERE doitt = ? LIMIT 2");
    const addressQuery = this.db.prepare("SELECT * FROM address_matches WHERE bin = ? ORDER BY row_number");
    const issueQuery = this.db.prepare(
      "SELECT source, reason, row_number FROM issues WHERE bin = ? ORDER BY source, reason, row_number",
    );
    for (const row of query.iterate(...(pilot ?? []))) {
      const building = row as Footprint;
      const { bin, doitt, base, map } = building;
      const points = pointQuery.all(doitt) as Footprint[];
      const candidate = points[0];
      let point: Footprint | null = null;
      if (!points.length) {
        this.issue({ source: "points", reason: "missing_point", bin, detail: { doitt } });
      } else if (points.length > 1) {
        this.issue({ source: "points", reason: "conflicting_point_records", bin,
          detail: { doitt, pointRows: points.map(point => point.row_number) } });
      } else if (candidate.bin !== bin) {
        this.issue({ source: "points", reason: "point_bin_mismatch", bin,
          detail: { doitt, pointRow: candidate.row_number } });
      } else if (!compatible(base, candidate.base) || !compatible(map, candidate.map)) {
        this.issue({ source: "points", reason: "conflicting_point_identifiers", bin,
          detail: { doitt, pointRow: candidate.row_number } });
      } else if (candidate.lon === null || candidate.lat === null) {
        this.issue({ source: "points", reason: "invalid_point_coordinates", bin,
          detail: { doitt, pointRow: candidate.row_number } });
      } else {
        point = candidate;
      }
      const addresses = new Map<string, Address>();
      const conflictingZips = new Set<string>();
      for (const row of addressQuery.iterate(bin)) {
        const { row_number, bbl, billing, borough, house, street, zip, ordinary, accepted, corroborated,
          end_line, pad_version, sha256 } =
          row as Omit<Address, "bblVerified" | "ordinary" | "origins"> & { ordinary: number; row_number: number; bbl: string | null;
            billing: string | null; accepted: number; corroborated: number; end_line: number;
            pad_version: string; sha256: string };
        if (!accepted) {
          this.issue({ source: "adr", reason: "conflicting_bbl", row_number, bin, detail: { bbl, billing, base, map } });
          continue;
        }
        if (!bbl || (!base && !map)) this.issue({ source: "adr", reason: "matched_by_bin_only", row_number, bin });
        const key = JSON.stringify([house.toLowerCase(), street.toLowerCase()]);
        const prior = addresses.get(key);
        if (prior) this.issue({ source: "adr", reason: "duplicate_address", row_number, bin });
        if (prior?.zip && zip && prior.zip !== zip) {
          this.issue({ source: "adr", reason: "conflicting_zip", row_number, bin, detail: { prior: prior.zip, zip } });
          conflictingZips.add(key);
        }
        if (prior) {
          prior.origins.push({ recordNumber: row_number, endLine: end_line, padVersion: pad_version, sha256 });
          prior.zip = conflictingZips.has(key) ? null : prior.zip ?? zip;
          prior.ordinary ||= Boolean(ordinary);
          prior.bblVerified ||= Boolean(corroborated);
        } else {
          addresses.set(key, { borough, house, street, zip, ordinary: Boolean(ordinary),
            bblVerified: Boolean(corroborated),
            origins: [{ recordNumber: row_number, endLine: end_line, padVersion: pad_version, sha256 }] });
        }
      }
      if (!addresses.size) this.issue({ source: "adr", reason: "no_matched_address", bin });
      yield { ...building, point, addresses: [...addresses.values()], qualityIssues: issueQuery.all(bin) as Candidate["qualityIssues"] };
    }
  }
}

function address(row: Row) {
  const bin = binId(row.bin);
  if (!bin) return { reason: "invalid_bin" } as const;
  const borough = row.boro.trim();
  if (borough !== bin[0]) return { reason: "conflicting_borough" } as const;
  const type = row.addrtype.trim();
  if (type !== "" && type !== "V") return { reason: "unsupported_address_type" } as const;
  const house = row.lhnd.trim().replace(/\s+/g, " ");
  const high = row.hhnd.trim().replace(/\s+/g, " ");
  const street = row.stname.trim().replace(/\s+/g, " ");
  if (!house || !street || !/^\d[\dA-Za-z /-]*$/.test(house)) return { reason: "invalid_address" } as const;
  if (house.toUpperCase() !== high.toUpperCase()) return { reason: "address_range" } as const;
  const zip = row.zipcode.trim();
  return { bin, bbl: lot(borough, row.block.trim(), row.lot.trim()), borough: Number(borough),
    house, street, zip: /^\d{5}$/.test(zip) ? zip : null, ordinary: type === "" };
}
