import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { syntheticBin, seedResidencyBuilding } from "./residency-integration.mjs";

export async function reviewTestUrl(admin, url, password, name) {
  const login = `review_drafts_${name}`;
  await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'; GRANT renttruth_review_runtime TO ${login}`);
  const connection = new URL(url);
  connection.username = login;
  connection.password = password;
  return connection.href;
}

export async function checkReviewDrafts(t, admin, url, password) {
  const building = await seedResidencyBuilding(admin);
  const pool = new Pool({ connectionString: await reviewTestUrl(admin, url, password, "integration") });
  t.after(() => pool.end());
  async function actor(verified = true) {
    const id = randomUUID();
    await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified") VALUES ($1,'',$1 || '@example.test',$2)`, [id, verified]);
    await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
      VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [id]);
    return id;
  }
  const author = await actor();
  const secondSession = randomUUID();
  await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
    VALUES ($1,$1,$2,now()+interval '1 hour',now())`, [secondSession, author]);
  const unverified = await actor(false);
  const stranger = await actor();
  const claim = (await admin.query(`INSERT INTO rt_residency.claims(account_id,building_id,status)
    VALUES ($1,$2,'verified') RETURNING id`, [author, building])).rows[0].id;
  const editor = async id => (await pool.query("SELECT rt_reviews.review_editor($1,$2) AS editor", [id, syntheticBin])).rows[0].editor;
  const save = async (id, version, body, scores, step) => (await pool.query(
    "SELECT rt_reviews.save_draft($1,$2,$3,$4,$5,$6) AS version", [id, syntheticBin, version, body, scores, step],
  )).rows[0].version;
  const submit = async (id, version) => (await pool.query("SELECT rt_reviews.submit_draft($1,$2,$3) AS id",
    [id, syntheticBin, version])).rows[0].id;
  const empty = Array(16).fill(null);

  assert.deepEqual((await editor(author)).scores, empty);
  assert.equal(await editor(unverified), null);
  assert.equal(await editor(stranger), null);
  await assert.rejects(save(stranger, null, "Foreign", empty, 0), { code: "42501" });
  await assert.rejects(pool.query("SELECT * FROM rt_reviews.drafts"), { code: "42501" });
  await assert.rejects(save(author, null, "Wrong number of values", [1], 0), { code: "23514" });
  await assert.rejects(save(author, null, "Rating outside the scale", [6, ...empty.slice(1)], 0), { code: "23514" });

  const blank = await save(author, null, "\n\t ", empty, 0);
  await assert.rejects(submit(author, blank), { code: "23514" });
  const scores = [null, 0, ...empty.slice(2)];
  const version = await save(author, blank, "Synthetic private text-only review", scores, 2);
  assert.deepEqual(await editor(secondSession), {
    version, body: "Synthetic private text-only review", scores, step: 2, previous: false,
  });
  assert.equal((await pool.query("SELECT * FROM rt_reviews.my_drafts($1)", [stranger])).rowCount, 0);
  assert.deepEqual((await pool.query("SELECT * FROM rt_reviews.my_drafts($1)", [author])).rows, [{ bin: syntheticBin }]);
  await admin.query("DELETE FROM rt_auth.session WHERE id=$1", [author]);
  assert.equal(await editor(author), null);
  const contenders = await Promise.allSettled([save(secondSession, version, "Saved tab A", scores, 3),
    save(secondSession, version, "Saved tab B", scores, 3)]);
  const successes = contenders.filter(result => result.status === "fulfilled");
  assert.equal(successes.length, 1);
  assert.equal(contenders.find(result => result.status === "rejected").reason.code, "RT010");
  const submissionVersion = successes[0].value;
  const submissions = await Promise.allSettled([submit(secondSession, submissionVersion), submit(secondSession, submissionVersion)]);
  assert.equal(submissions.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(submissions.find(result => result.status === "rejected").reason.code, "RT010");
  const revision = submissions.find(result => result.status === "fulfilled").value;
  const written = (await admin.query(`SELECT v.review_id,v.submitted_at,
    (SELECT count(score)::int FROM rt_reviews.revision_scores WHERE revision_id=v.id) AS scores
    FROM rt_reviews.revisions v WHERE v.id=$1`, [revision])).rows[0];
  assert.ok(written.submitted_at);
  assert.equal(written.scores, 0);
  assert.equal((await admin.query("SELECT 1 FROM rt_reviews.publications WHERE review_id=$1", [written.review_id])).rowCount, 0);
  assert.equal((await editor(secondSession)).previous, true);

  const edit = await save(secondSession, null, "Synthetic edited review", [5, 4, 3, 2, 1, ...empty.slice(5)], 3);
  await admin.query("UPDATE rt_residency.claims SET status='revoked' WHERE id=$1", [claim]);
  await assert.rejects(submit(secondSession, edit), { code: "42501" });
  await admin.query("UPDATE rt_residency.claims SET status='verified', moved_out_on=current_date - interval '25 months' WHERE id=$1", [claim]);
  assert.equal(await editor(secondSession), null);
  await assert.rejects(submit(secondSession, edit), { code: "42501" });
  await admin.query("UPDATE rt_residency.claims SET moved_out_on=NULL WHERE id=$1", [claim]);
  const editedRevision = await submit(secondSession, edit);
  const update = (await admin.query("SELECT review_id,revision_number FROM rt_reviews.revisions WHERE id=$1", [editedRevision])).rows[0];
  assert.deepEqual(update, { review_id: written.review_id, revision_number: 2 });
  await save(secondSession, null, "Unsaved for public consumption", empty, 1);
  await admin.query("SELECT rt_access.purge_identity($1)", [author]);
  assert.equal((await admin.query("SELECT 1 FROM rt_reviews.drafts WHERE claim_id=$1", [claim])).rowCount, 0);
}
