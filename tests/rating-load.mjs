import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

export async function checkRatingLoad(admin, t) {
  const db = await admin.connect();
  try {
    await db.query("BEGIN");
    await db.query(`CREATE TEMP TABLE rating_fixture (
      size integer, building uuid, author text, claim uuid, review uuid, revision uuid, independence uuid
    ) ON COMMIT DROP`);
    const sizes = [5, 100, 1000, 5000];
    const buildings = sizes.map(() => randomUUID());
    await db.query(`INSERT INTO public.buildings(id,source_name,retrieved_at)
      SELECT id,'Synthetic rating benchmark',now() FROM unnest($1::uuid[]) b(id)`, [buildings]);
    await db.query(`INSERT INTO rating_fixture
      SELECT b.size,b.id,gen_random_uuid()::text,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid()
      FROM unnest($1::uuid[],$2::int[]) b(id,size) CROSS JOIN LATERAL generate_series(1,b.size)`, [buildings, sizes]);
    await db.query(`
      INSERT INTO rt_auth."user"(id,name,email,"emailVerified")
        SELECT author,'Synthetic rating benchmark',author || '@example.test',true FROM rating_fixture;
      INSERT INTO rt_residency.claims(id,account_id,building_id,status)
        SELECT claim,author,building,'verified' FROM rating_fixture;
      INSERT INTO rt_reviews.reviews(id,author_id,building_id,claim_id)
        SELECT review,author,building,claim FROM rating_fixture;
      INSERT INTO rt_reviews.revisions(id,review_id,revision_number,body)
        SELECT revision,review,1,'Synthetic benchmark review' FROM rating_fixture;
      INSERT INTO rt_reviews.revision_scores(revision_id,indicator_id,score)
        SELECT revision,i.id,CASE WHEN i.id <= 5 THEN 3 ELSE 5 END
        FROM rating_fixture CROSS JOIN rt_reviews.indicators i;
      UPDATE rt_reviews.revisions v SET submitted_at=now() FROM rating_fixture f WHERE f.revision=v.id;
      WITH decisions AS (
        INSERT INTO rt_reviews.moderation_decisions(review_id,revision_id,outcome,reason_code)
        SELECT review,revision,'approved','policy_checked' FROM rating_fixture
        RETURNING id,review_id,revision_id
      )
      INSERT INTO rt_reviews.publications(review_id,revision_id,decision_id,show_month)
        SELECT review_id,revision_id,id,false FROM decisions;
      INSERT INTO rt_reviews.independence_groups(id,building_id)
        SELECT independence,building FROM rating_fixture;
      INSERT INTO rt_reviews.independence_members(review_id,building_id,group_id)
        SELECT review,building,independence FROM rating_fixture;
      INSERT INTO rt_reviews.rating_admissions(review_id,building_id,group_id)
        SELECT review,building,independence FROM rating_fixture;
      ANALYZE rt_reviews.reviews,rt_reviews.revision_scores,rt_reviews.rating_admissions,rt_reviews.publications,
        rt_residency.claims,rt_access.principals;
    `);
    const sql = "SELECT * FROM rt_reviews.rating_snapshot($1)";
    for (const [index, building] of buildings.entries()) {
      const expected = sizes[index];
      const rows = (await db.query(sql, [building])).rows;
      assert.equal(rows.length, 17);
      assert.ok(rows.every(row => Number(row.response_count) === expected));
      assert.equal(Number(rows.find(row => row.indicator_id === null).score), 4.375);
      const durations = [];
      for (let repetition = 0; repetition < 10; repetition++) {
        const start = performance.now();
        await db.query(sql, [building]);
        durations.push(performance.now() - start);
      }
      durations.sort((a, b) => a - b);
      const plan = (await db.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, [building])).rows[0]["QUERY PLAN"][0];
      const scans = new Set();
      function collect(node) {
        if (node["Relation Name"] || node["Index Name"]) scans.add(node["Index Name"] ?? node["Relation Name"] + " " + node["Node Type"]);
        for (const child of node.Plans ?? []) collect(child);
      }
      collect(plan.Plan);
      assert.notEqual(plan.Plan["Node Type"], "Function Scan");
      t.diagnostic(`${expected} reviews: median ${durations[5].toFixed(2)} ms, max ${durations.at(-1).toFixed(2)} ms, ${plan.Plan["Shared Hit Blocks"]} shared hits, ${plan.Plan["Temp Written Blocks"]} temp writes. Scans: ${[...scans].join(", ")}`);
    }
    const employee = randomUUID();
    await db.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified","twoFactorEnabled")
      VALUES ($1,'',$1 || '@example.test',true,true)`, [employee]);
    await db.query("UPDATE rt_access.principals SET role='moderator' WHERE user_id=$1", [employee]);
    await db.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
      VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [employee]);
    await db.query("INSERT INTO rt_access.session_assurance(session_id,method) VALUES ($1,'totp')", [employee]);
    const metrics = "SELECT * FROM rt_reviews.queue_metrics($1,'moderation')";
    const count = async () => Number((await db.query(metrics, [employee])).rows.find(row => row.metric === "reviews").total);
    const baseline = await count();
    await db.query(`INSERT INTO rt_reviews.revisions(review_id,revision_number,body)
        SELECT review,2,'Synthetic pending revision' FROM rating_fixture;
      INSERT INTO rt_reviews.revision_scores(revision_id,indicator_id,score)
        SELECT v.id,i.id,NULL FROM rating_fixture f
        JOIN rt_reviews.revisions v ON v.review_id=f.review AND v.revision_number=2
        CROSS JOIN rt_reviews.indicators i;
      UPDATE rt_reviews.revisions v SET submitted_at=now() FROM rating_fixture f WHERE f.review=v.review_id AND v.revision_number=2;
      ANALYZE rt_reviews.revisions;
      SET LOCAL statement_timeout='5s';`);
    assert.equal(await count(), baseline + 6105);
    await db.query("INSERT INTO rt_reviews.staff_building_conflicts VALUES ($1,$2)", [employee, buildings.at(-1)]);
    assert.equal(await count(), baseline + 1105);
    const plan = (await db.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + metrics, [employee])).rows[0]["QUERY PLAN"][0];
    t.diagnostic(`Queue metrics over 6105 pending revisions: ${plan["Execution Time"]} ms, ${plan.Plan["Shared Hit Blocks"]} shared hits.`);
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
}
