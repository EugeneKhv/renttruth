// Cache schema, privileges and limits on an in-memory PostgreSQL.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresCacheStore, createCache } from "../src/lib/server/city-data/cache.ts";

const migration = "20261210000100_create_city_data_cache.sql";
const denied = { code: "42501" };

test("cache role can only use the bounded functions", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  await db.exec(`
    CREATE TABLE public.private_data (secret text);
    CREATE SCHEMA other; CREATE TABLE other.private_data (secret text);
    CREATE ROLE renttruth_city_cache_app LOGIN NOBYPASSRLS; GRANT renttruth_city_cache TO renttruth_city_cache_app;
    CREATE ROLE renttruth_other LOGIN NOBYPASSRLS;
  `);
  assert.equal((await db.query(
    "SELECT relpersistence FROM pg_class WHERE oid='rt_city_cache.entries'::regclass")).rows[0].relpersistence, "u");

  await db.exec("SET ROLE renttruth_other");
  await assert.rejects(db.query("SELECT * FROM rt_city_cache.fetch('v1:a:1:b')"), denied);
  await db.exec("RESET ROLE; SET ROLE renttruth_city_cache_app");
  for (const sql of [
    "SELECT * FROM rt_city_cache.entries",
    "DELETE FROM rt_city_cache.entries",
    "TRUNCATE rt_city_cache.entries",
    "SELECT * FROM public.private_data",
    "SELECT * FROM other.private_data",
    "SELECT rt_city_cache.purge_source('nyc-open-data')",
    "CREATE TABLE rt_city_cache.extra (id int)",
  ]) await assert.rejects(db.query(sql), denied, sql);

  const store = createPostgresCacheStore((sql, parameters) => db.query(sql, parameters));
  const entry = (payload, fresh = 3_600_000, stale = 7_200_000) =>
    ({ payload, freshUntil: Date.now() + fresh, staleUntil: Date.now() + stale });
  const key = id => `v1:hpd-building-facts:1:100000${id}`;

  await store.set(key(1), "nyc-open-data", entry("first"));
  await store.set(key(1), "nyc-open-data", entry("second"));
  assert.equal((await store.get(key(1))).payload, "second");
  await store.set(key(2), "nyc-open-data", entry("expired", -2_000, -1_000));
  assert.equal(await store.get(key(2)), null);

  await assert.rejects(store.set(key(3), "nyc-open-data", entry("x".repeat(262_145))), { code: "23514" });
  await assert.rejects(store.set("bad key", "nyc-open-data", entry("x")), { code: "23514" });
  await assert.rejects(store.set(key(3), "nyc-open-data", entry("x", 0, 92 * 86_400_000)), { code: "23514" });

  let result = (await db.query("SELECT * FROM rt_city_cache.maintain()")).rows[0];
  assert.deepEqual([Number(result.removed), Number(result.entries), result.truncated], [1, 1, false]);
  assert.ok(Number(result.total_bytes) > 0);

  await store.set(key(4), "nyc-open-data", entry("y".repeat(100)));
  await store.set(key(5), "nyc-open-data", entry("z".repeat(100)));
  result = (await db.query("SELECT * FROM rt_city_cache.maintain(150)")).rows[0];
  assert.deepEqual([Number(result.entries), Number(result.payload_bytes)], [1, 100]);
  assert.ok(await store.get(key(5)), "the newest entry survives");

  // An application restart reads what the previous process stored.
  const cache = createCache({ store });
  assert.equal((await cache.get(key(5))).payload, "z".repeat(100));

  await db.exec("RESET ROLE");
  assert.equal(Number((await db.query("SELECT rt_city_cache.purge_source('nyc-open-data') AS n")).rows[0].n), 1);
});
