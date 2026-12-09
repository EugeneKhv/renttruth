import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

export async function checkReviewSchema(admin, sourceUrl, password) {
  const clients = [];
  async function connect(role) {
    await admin.query(`CREATE ROLE ${role}_test LOGIN PASSWORD '${password}'; GRANT ${role} TO ${role}_test`);
    const url = new URL(sourceUrl);
    url.username = role + "_test";
    url.password = password;
    const client = new Client({ connectionString: url.href });
    await client.connect();
    clients.push(client);
    return client;
  }
  const author = randomUUID();
  const staff = randomUUID();
  const verifier = randomUUID();
  const building = randomUUID();
  const claim = randomUUID();
  const caseId = randomUUID();
  const scores = [5, 5, 5, 5, 5, ...Array(11).fill(null)];
  const submit = "SELECT rt_reviews.submit_revision($1, $2, $3, $4::smallint[]) AS id";
  const moderate = `SELECT rt_reviews.moderate($1,$2,$3::text,
    CASE WHEN $3::text='approved' THEN 'policy_checked' ELSE 'privacy' END,true,NULL)`;
  try {
    const app = await connect("renttruth_review_runtime");
    const moderator = await connect("renttruth_review_moderator");
    const checker = await connect("renttruth_residency_verifier");
    const parallelUrl = new URL(sourceUrl);
    parallelUrl.username = "renttruth_review_runtime_test";
    parallelUrl.password = password;
    const parallel = new Client({ connectionString: parallelUrl.href });
    await parallel.connect();
    clients.push(parallel);
    await admin.query(`INSERT INTO public.buildings(id, source_name, retrieved_at) VALUES ($1, 'test', now())`, [building]);
    const createUser = async (id, isStaff) => {
      await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified","twoFactorEnabled")
        VALUES ($1,'',$1 || '@example.test',true,$2)`, [id, isStaff]);
      if (isStaff) await admin.query("UPDATE rt_access.principals SET role = 'moderator' WHERE user_id = $1", [id]);
      await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
        VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [id]);
      if (isStaff) await admin.query("INSERT INTO rt_access.session_assurance(session_id,method) VALUES ($1,'totp')", [id]);
    };
    await createUser(author, false);
    await createUser(staff, true);
    await createUser(verifier, true);
    await assert.rejects(app.query("SELECT rt_residency.open_claim($1,$2)", [author, building]), { code: "42501" });
    await admin.query("INSERT INTO rt_residency.claims(id,account_id,building_id) VALUES ($1,$2,$3)", [claim, author, building]);
    await admin.query("INSERT INTO rt_residency.cases(id,claim_id,kind) VALUES ($1,$2,'initial')", [caseId, claim]);

    const decide = "SELECT rt_residency.decide_case($1,$2,'verified','document_match',NULL)";
    await assert.rejects(checker.query(decide, [verifier, caseId]), { code: "42501" });
    await assert.rejects(moderator.query(decide, [staff, caseId]), { code: "42501" });
    await assert.rejects(checker.query("SELECT * FROM rt_reviews.revisions"), { code: "42501" });
    await assert.rejects(app.query("SELECT * FROM rt_residency.claims"), { code: "42501" });
    await assert.rejects(moderator.query("SELECT * FROM rt_residency.case_decisions"), { code: "42501" });
    await admin.query("INSERT INTO rt_access.residency_assignments(case_id,user_id) VALUES ($1,$2)", [caseId, verifier]);
    await assert.rejects(checker.query(decide, [verifier, caseId]), { code: "42501" });
    await admin.query("UPDATE rt_residency.claims SET status='verified' WHERE id=$1", [claim]);
    await assert.rejects(app.query(submit, [verifier, claim, "Foreign claim", scores]), { code: "42501" });
    await assert.rejects(admin.query("INSERT INTO rt_reviews.reviews(author_id,building_id,claim_id) VALUES ($1,$2,$3)",
      [verifier, building, claim]), { code: "23503" });
    await admin.query("UPDATE rt_residency.claims SET moved_out_on = current_date - interval '25 months' WHERE id=$1", [claim]);
    await assert.rejects(app.query(submit, [author, claim, "Too late", scores]), { code: "42501" });
    await admin.query("UPDATE rt_residency.claims SET moved_out_on = current_date - interval '23 months' WHERE id=$1", [claim]);

    const submissions = await Promise.all([app, parallel].map((client, index) =>
      client.query(submit, [author, claim, "Resident revision " + index, scores])));
    const ids = submissions.map(result => result.rows[0].id);
    const { rows: revisions } = await admin.query(`SELECT id, review_id, revision_number FROM rt_reviews.revisions
      WHERE id = any($1::uuid[]) ORDER BY revision_number`, [ids]);
    assert.deepEqual(revisions.map(row => row.revision_number), [1, 2]);
    const [{ id: first, review_id: review }, { id: second }] = revisions;
    assert.equal(revisions[1].review_id, review);
    const draft = (await admin.query(`INSERT INTO rt_reviews.revisions(review_id,revision_number,body)
      VALUES ($1,3,'Unsubmitted draft') RETURNING id`, [review])).rows[0].id;
    await assert.rejects(admin.query(`INSERT INTO rt_reviews.moderation_decisions(review_id,revision_id,outcome,reason_code)
      VALUES ($1,$2,'approved','policy')`, [review, draft]), { code: "23514" });
    await assert.rejects(admin.query("UPDATE rt_reviews.revisions SET body='edited' WHERE id=$1", [first]), { code: "55000" });
    await assert.rejects(admin.query("UPDATE rt_reviews.revision_scores SET score=1 WHERE revision_id=$1", [first]), { code: "55000" });
    await assert.rejects(checker.query(moderate, [verifier, first, "approved"]), { code: "42501" });
    await moderator.query(moderate, [staff, first, "approved"]);
    await moderator.query(moderate, [staff, second, "rejected"]);
    const { rows: [publication] } = await admin.query("SELECT * FROM rt_reviews.publications WHERE review_id=$1", [review]);
    assert.equal(publication.revision_id, first);
    await assert.rejects(admin.query("UPDATE rt_reviews.publications SET revision_id=$1 WHERE review_id=$2", [second, review]), { code: "23503" });

    const group = randomUUID();
    await admin.query("INSERT INTO rt_reviews.independence_groups(id,building_id) VALUES ($1,$2)", [group, building]);
    const admit = "INSERT INTO rt_reviews.rating_admissions(review_id,building_id,group_id) VALUES ($1,$2,$3)";
    const member = "INSERT INTO rt_reviews.independence_members(review_id,building_id,group_id) VALUES ($1,$2,$3)";
    await admin.query(member, [review, building, group]);
    await admin.query(admit, [review, building, group]);
    const eligibleEdit = (await app.query(submit, [author, claim, "Eligible edit", scores])).rows[0].id;
    await moderator.query(moderate, [staff, eligibleEdit, "approved"]);
    assert.equal((await admin.query("SELECT * FROM rt_reviews.rating_admissions WHERE review_id=$1", [review])).rowCount, 1);
    const shortEdit = (await app.query(submit, [author, claim, "Four scored indicators", [5, 5, 5, 5, ...Array(12).fill(null)]])).rows[0].id;
    await moderator.query(moderate, [staff, shortEdit, "approved"]);
    await assert.rejects(admin.query(admit, [review, building, group]), { code: "23514" });
    const restoredScores = (await app.query(submit, [author, claim, "Five scored indicators", scores])).rows[0].id;
    await moderator.query(moderate, [staff, restoredScores, "approved"]);
    await admin.query(admit, [review, building, group]);
    assert.equal((await admin.query("SELECT * FROM rt_reviews.building_ratings WHERE building_id=$1", [building])).rowCount, 0);

    for (let index = 0; index < 4; index++) {
      const other = randomUUID();
      await createUser(other, false);
      const otherClaim = (await admin.query(`INSERT INTO rt_residency.claims(account_id, building_id, status)
        VALUES ($1,$2,'verified') RETURNING id`, [other, building])).rows[0].id;
      const otherScores = index === 0 ? Array(16).fill(null) : Array(16).fill(1);
      const otherRevision = (await app.query(submit, [other, otherClaim, "Independent resident", otherScores])).rows[0].id;
      await moderator.query(moderate, [staff, otherRevision, "approved"]);
      const otherReview = (await admin.query("SELECT review_id FROM rt_reviews.revisions WHERE id=$1", [otherRevision])).rows[0].review_id;
      await admin.query(member, [otherReview, building, group]);
      await assert.rejects(admin.query(admit, [otherReview, building, group]), { code: index === 0 ? "23514" : "23505" });
      if (index === 0) {
        const scored = (await app.query(submit, [other, otherClaim, "Scored revision", Array(16).fill(1)])).rows[0].id;
        await moderator.query(moderate, [staff, scored, "approved"]);
      }
      const separateGroup = randomUUID();
      await admin.query("INSERT INTO rt_reviews.independence_groups(id,building_id) VALUES ($1,$2)", [separateGroup, building]);
      await admin.query("UPDATE rt_reviews.independence_members SET group_id=$1 WHERE review_id=$2", [separateGroup, otherReview]);
      await admin.query(admit, [otherReview, building, separateGroup]);
    }
    const aggregate = await admin.query("SELECT score FROM rt_reviews.building_ratings WHERE building_id=$1", [building]);
    assert.equal(Number(aggregate.rows[0].score), 1.8);
    assert.equal((await admin.query("SELECT * FROM rt_reviews.indicator_ratings WHERE building_id=$1", [building])).rowCount, 5);

    await admin.query("UPDATE rt_residency.claims SET moved_out_on = current_date - interval '25 months' WHERE id=$1", [claim]);
    assert.equal((await admin.query("SELECT * FROM rt_reviews.building_ratings WHERE building_id=$1", [building])).rowCount, 1);
    await admin.query("UPDATE rt_residency.claims SET moved_out_on = current_date - interval '23 months' WHERE id=$1", [claim]);
    const next = (await app.query(submit, [author, claim, "Awaiting moderation", scores])).rows[0].id;
    await admin.query("BEGIN");
    try {
      await admin.query("UPDATE rt_residency.claims SET status='revoked' WHERE id=$1", [claim]);
      const decision = assert.rejects(moderator.query(moderate, [staff, next, "approved"]), { code: "23514" });
      await admin.query("COMMIT");
      await decision;
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
    assert.equal((await admin.query("SELECT * FROM rt_reviews.building_ratings WHERE building_id=$1", [building])).rowCount, 0);
    assert.equal((await admin.query("SELECT * FROM rt_reviews.publications WHERE review_id=$1", [review])).rowCount, 0);
    await admin.query("SELECT rt_access.purge_identity($1)", [author]);
    assert.equal((await admin.query("SELECT * FROM rt_reviews.revisions WHERE review_id=$1", [review])).rowCount, 0);
    assert.equal((await admin.query("SELECT * FROM rt_residency.claims WHERE id=$1", [claim])).rowCount, 0);
    const published = (await admin.query(`SELECT r.id,r.author_id FROM rt_reviews.reviews r
      JOIN rt_reviews.publications p ON p.review_id=r.id WHERE r.building_id=$1 LIMIT 1`, [building])).rows[0];
    await admin.query("SELECT rt_access.purge_identity($1)", [published.author_id]);
    assert.equal((await admin.query("SELECT * FROM rt_reviews.publications WHERE review_id=$1", [published.id])).rowCount, 0);
    assert.equal((await admin.query("SELECT * FROM rt_reviews.rating_admissions WHERE review_id=$1", [published.id])).rowCount, 0);
    await admin.query("SELECT rt_access.replay_recovery('[]', now())");
    assert.equal((await admin.query("SELECT * FROM rt_reviews.publications")).rowCount, 0);
    assert.equal((await admin.query("SELECT * FROM rt_residency.claims WHERE status='verified'")).rowCount, 0);
  } finally {
    await Promise.all(clients.map(client => client.end()));
  }
}
