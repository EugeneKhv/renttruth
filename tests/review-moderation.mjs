import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { seedResidencyBuilding, syntheticBin } from "./residency-integration.mjs";
import { reviewTestUrl } from "./review-drafts.mjs";

export async function moderationTestUrl(admin, url, password, suffix) {
  const login = "moderation_test_" + suffix;
  await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}'; GRANT renttruth_review_moderator TO ${login}`);
  const connection = new URL(url);
  connection.username = login;
  connection.password = password;
  return connection.href;
}

export async function checkReviewModeration(t, admin, url, password) {
  const building = await seedResidencyBuilding(admin);
  const writer = new Pool({ connectionString: await reviewTestUrl(admin, url, password, "moderation") });
  const staff = new Pool({ connectionString: await moderationTestUrl(admin, url, password, "integration") });
  t.after(() => Promise.all([writer.end(), staff.end()]));
  const ratings = [1, 2, 3, 4, 5, ...Array(11).fill(null)];
  async function actor(role = "user") {
    const id = randomUUID();
    const privileged = role !== "user";
    await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified","twoFactorEnabled")
      VALUES ($1,'Synthetic Private Name',$1 || '@example.test',true,$2)`, [id, privileged]);
    if (privileged) await admin.query("UPDATE rt_access.principals SET role=$2 WHERE user_id=$1", [id, role]);
    await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
      VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [id]);
    if (privileged) await admin.query("INSERT INTO rt_access.session_assurance(session_id,method) VALUES ($1,'totp')", [id]);
    const claim = (await admin.query(`INSERT INTO rt_residency.claims(account_id,building_id,status)
      VALUES ($1,$2,'verified') RETURNING id`, [id, building])).rows[0].id;
    return { id, claim };
  }
  const submit = async (actor, content = "Synthetic resident experience", scores = ratings) => (await writer.query(`
    SELECT rt_reviews.submit_revision($1,$2,$3,$4::smallint[]) AS id`, [actor.id, actor.claim, content, scores])).rows[0].id;
  const decide = (actor, revision, action, reason, checked = true, independent = true) =>
    staff.query("SELECT rt_reviews.moderate($1,$2,$3,$4,$5,$6)", [actor.id, revision, action, reason, checked, independent]);
  const queue = async (session, filter = "pending", page = 1) => (await staff.query(
    "SELECT rt_reviews.moderation_queue($1,$2,$3) AS items", [session.id, filter, page],
  )).rows[0].items;
  const mine = async actor => (await writer.query("SELECT rt_reviews.my_reviews($1) AS items", [actor.id])).rows[0].items;
  const history = async (actor, id) => (await staff.query("SELECT rt_reviews.moderation_history($1,$2) AS events",
    [actor.id, id])).rows[0].events;
  const rating = async () => (await reader.query("SELECT rt_reviews.public_building_rating($1) AS rating",
    [syntheticBin])).rows[0].rating;
  const ratingLogin = "rating_test";
  await admin.query(`CREATE ROLE ${ratingLogin} LOGIN PASSWORD '${password}'; GRANT renttruth_rating_reader TO ${ratingLogin}`);
  const ratingUrl = new URL(url);
  ratingUrl.username = ratingLogin;
  ratingUrl.password = password;
  const reader = new Pool({ connectionString: ratingUrl.href });
  t.after(() => reader.end());
  const hidden = await rating();
  assert.equal(hidden.overall, null);
  assert.equal(Object.keys(hidden.categories).length, 16);
  assert.ok(Object.values(hidden.categories).every(value => value === null));
  await assert.rejects(reader.query("SELECT * FROM rt_reviews.rating_snapshot($1)", [building]), { code: "42501" });
  await assert.rejects(reader.query("SELECT * FROM rt_reviews.rating_inputs"), { code: "42501" });
  assert.equal((await reader.query("SELECT rt_reviews.public_building_rating('1000001') AS rating")).rows[0].rating, null);

  const author = await actor();
  const moderator = await actor("moderator");
  const second = await actor("moderator");
  const independent = await actor("moderator");
  await assert.rejects(queue(author), { code: "42501" });
  await assert.rejects(writer.query("SELECT rt_reviews.moderation_queue($1,'pending',1)", [moderator.id]), { code: "42501" });
  await assert.rejects(staff.query("SELECT * FROM rt_residency.claims"), { code: "42501" });
  const ownRevision = await submit(moderator, "Moderator's own synthetic review");
  await assert.rejects(decide(moderator, ownRevision, "approved", "policy_checked"), { code: "42501" });
  assert.ok(!(await queue(moderator)).some(item => item.revision_id === ownRevision));

  const first = await submit(author, "Synthetic content that requires changes");
  const item = (await queue(moderator)).find(row => row.revision_id === first);
  assert.equal(item.address, "999 Synthetic Example Way");
  assert.equal(item.bin, syntheticBin);
  assert.deepEqual(item.scores, ratings);
  assert.doesNotMatch(JSON.stringify(item), /Synthetic Private Name|@example\.test|author_id|claim_id/);
  await assert.rejects(decide(moderator, first, "rejected", "low_score"), { code: "22023" });
  await assert.rejects(decide(moderator, first, "approved", "policy_checked", false), { code: "22023" });
  const decisions = await Promise.allSettled([
    decide(moderator, first, "changes_requested", "privacy"),
    decide(second, first, "changes_requested", "privacy"),
  ]);
  assert.equal(decisions.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(decisions.find(result => result.status === "rejected").reason.code, "RT011");
  const own = (await mine(author))[0];
  assert.equal(own.status, "changes_requested");
  assert.equal(own.reason, "privacy");
  assert.deepEqual(await mine(independent), []);
  const recorded = (await history(independent, own.id))[0];
  assert.ok(recorded.staff_id === moderator.id || recorded.staff_id === second.id);
  assert.ok(recorded.decided_at);
  const appealAllowed = async id => (await staff.query("SELECT rt_reviews.can_review_appeal($1,$2) AS ok", [id, own.id])).rows[0].ok;
  assert.equal(await appealAllowed(recorded.staff_id), false);
  assert.equal(await appealAllowed(independent.id), true);

  const published = await submit(author, "Synthetic cleaned draft");
  await decide(moderator, published, "approved", "policy_checked");
  const another = await actor();
  const otherRevision = await submit(another);
  await admin.query(`INSERT INTO rt_reviews.independence_members(review_id,building_id,group_id)
    SELECT r.id,a.building_id,a.group_id FROM rt_reviews.revisions v JOIN rt_reviews.reviews r ON r.id=v.review_id
    CROSS JOIN rt_reviews.rating_admissions a WHERE v.id=$1 AND a.review_id=$2`, [otherRevision, own.id]);
  await decide(moderator, otherRevision, "approved", "policy_checked");
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM rt_reviews.rating_admissions WHERE building_id=$1", [building])).rows[0].count, 1);
  for (let i = 0; i < 4; i++) {
    const contributor = await actor();
    const scores = i === 3 ? Array(16).fill(5) : ratings;
    await decide(second, await submit(contributor, "Synthetic contributor", scores), "approved", "policy_checked");
    if (i < 3) assert.deepEqual(await rating(), hidden);
  }
  assert.equal((await admin.query("SELECT response_count FROM rt_reviews.building_ratings WHERE building_id=$1", [building])).rows[0].response_count, "5");
  const initialRating = await rating();
  assert.deepEqual(initialRating.overall, { score: 3.4, responseRange: "5-9" });
  assert.deepEqual(initialRating.categories.sound_insulation, { score: 1.8, responseRange: "5-9" });
  assert.equal(initialRating.categories.water_supply, null);
  const unsafe = await submit(author, "Synthetic contact private@example.test");
  await assert.rejects(decide(second, unsafe, "approved", "policy_checked"), { code: "RT015" });
  assert.deepEqual(await rating(), initialRating);
  const edited = await submit(author, "Synthetic edit of a published review", [5, 5, 5, 5, 5, 5, ...Array(10).fill(null)]);
  assert.equal((await admin.query("SELECT revision_id FROM rt_reviews.publications WHERE review_id=$1", [own.id])).rows[0].revision_id, published);
  assert.deepEqual(await rating(), initialRating);
  const approval = await staff.connect();
  try {
    await approval.query("BEGIN");
    await approval.query("SELECT rt_reviews.moderate($1,$2,'approved','policy_checked',true,true)", [second.id, edited]);
    assert.deepEqual(await rating(), initialRating);
    await approval.query("COMMIT");
  } finally {
    await approval.query("ROLLBACK");
    approval.release();
  }
  assert.deepEqual((await rating()).overall, { score: 3.8, responseRange: "5-9" });
  assert.equal((await admin.query("SELECT revision_id FROM rt_reviews.publications WHERE review_id=$1", [own.id])).rows[0].revision_id, edited);
  assert.equal((await queue(moderator, "published")).find(row => row.review_id === own.id).rating_admitted, true);
  await assert.rejects(decide(moderator, published, "suspended", "privacy"), { code: "RT011" });
  await decide(moderator, edited, "suspended", "coordination");
  assert.equal((await mine(author))[0].status, "suspended");
  assert.equal((await admin.query("SELECT 1 FROM rt_reviews.rating_admissions WHERE review_id=$1", [own.id])).rowCount, 0);
  assert.equal((await admin.query("SELECT 1 FROM rt_reviews.building_ratings WHERE building_id=$1", [building])).rowCount, 0);
  assert.deepEqual(await rating(), hidden);

  const resubmitted = await submit(author, "Synthetic revised text");
  await decide(second, resubmitted, "approved", "policy_checked");
  assert.deepEqual(await rating(), initialRating);
  const pending = await submit(author, "Synthetic pending edit");
  await assert.rejects(writer.query("SELECT rt_reviews.withdraw_review($1,$2,$3)", [another.id, own.id, pending]), { code: "42501" });
  await writer.query("SELECT rt_reviews.withdraw_review($1,$2,$3)", [author.id, own.id, pending]);
  assert.equal((await mine(author))[0].status, "withdrawn");
  await assert.rejects(decide(moderator, pending, "approved", "policy_checked"), { code: "RT011" });
  assert.equal((await admin.query("SELECT FROM rt_reviews.publications WHERE review_id=$1", [own.id])).rowCount, 0);
  assert.deepEqual(await rating(), hidden);

  const revoked = await actor();
  await decide(second, await submit(revoked), "approved", "policy_checked");
  assert.ok((await rating()).overall);
  await admin.query("UPDATE rt_residency.claims SET status='revoked' WHERE id=$1", [revoked.claim]);
  assert.deepEqual(await rating(), hidden);
  const erased = await actor();
  await decide(second, await submit(erased), "approved", "policy_checked");
  assert.ok((await rating()).overall);
  await admin.query("SELECT rt_access.purge_identity($1)", [erased.id]);
  assert.deepEqual(await rating(), hidden);

  // More than one page of distinct submitted revisions, then a deterministic page boundary.
  for (let i = 0; i < 22; i++) await submit(author, "Synthetic pagination revision " + i);
  const firstPage = (await queue(second)).slice(0, 20);
  const secondPage = await queue(second, "pending", 2);
  assert.equal(firstPage.length, 20);
  assert.ok(secondPage.length >= 2);
  assert.ok(secondPage.every(row => !firstPage.some(first => first.revision_id === row.revision_id)));
  const latest = (await mine(author))[0].revision_id;
  await admin.query("UPDATE rt_residency.claims SET status='revoked' WHERE id=$1", [author.claim]);
  await assert.rejects(decide(moderator, latest, "approved", "policy_checked"), { code: "23514" });

  const before = await history(independent, own.id);
  await admin.query("SELECT rt_access.replay_recovery('[]',now())");
  const after = await admin.query(`SELECT
     (SELECT count(*) FROM rt_reviews.moderation_decisions WHERE review_id=$1) +
     (SELECT count(*) FROM rt_reviews.publication_actions WHERE review_id=$1) AS count`, [own.id]);
  assert.equal(Number(after.rows[0].count), before.length);
  assert.equal((await admin.query("SELECT FROM rt_reviews.publications WHERE review_id=$1", [own.id])).rowCount, 0);
  await admin.query("SELECT rt_access.purge_identity($1)", [author.id]);
  assert.equal((await admin.query("SELECT FROM rt_reviews.publication_actions WHERE review_id=$1", [own.id])).rowCount, 0);
}
