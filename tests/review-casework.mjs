import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { seedResidencyBuilding, syntheticBin } from "./residency-integration.mjs";
import { reviewTestUrl } from "./review-drafts.mjs";
import { moderationTestUrl } from "./review-moderation.mjs";

export async function checkReviewCasework(t, admin, url, password, { beforeRecovery = false } = {}) {
  const building = await seedResidencyBuilding(admin);
  const writer = new Pool({ connectionString: await reviewTestUrl(admin, url, password, "casework") });
  const staff = new Pool({ connectionString: await moderationTestUrl(admin, url, password, "casework") });
  t.after(() => Promise.all([writer.end(), staff.end()]));
  async function actor(role = "user") {
    const id = randomUUID();
    await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified","twoFactorEnabled")
      VALUES ($1,'Synthetic case worker',$1||'@example.test',true,$2)`, [id, role !== "user"]);
    await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
      VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [id]);
    if (role !== "user") {
      await admin.query("UPDATE rt_access.principals SET role=$2 WHERE user_id=$1", [id, role]);
      await admin.query("INSERT INTO rt_access.session_assurance(session_id,method) VALUES ($1,'totp')", [id]);
    }
    return id;
  }
  // Create sessions sequentially in the single-connection test administrator pool.
  const authorId = await actor();
  const reporterId = await actor();
  const representativeId = await actor();
  const firstMod = await actor("moderator");
  const secondMod = await actor("moderator");
  const operatorId = await actor("admin");
  const claim = (await admin.query(`INSERT INTO rt_residency.claims(account_id,building_id,status)
    VALUES ($1,$2,'verified') RETURNING id`, [authorId, building])).rows[0].id;
  const scores = [4, 4, 4, 4, 4, ...Array(11).fill(null)];
  const revision = (await writer.query("SELECT rt_reviews.submit_revision($1,$2,$3,$4::smallint[]) AS id",
    [authorId, claim, "Synthetic resident casework review", scores])).rows[0].id;
  const { review_id: review, report_token: token } = (await admin.query("SELECT review_id,report_token FROM rt_reviews.revisions WHERE id=$1", [revision])).rows[0];
  const call = (db, name, args) => db.query(`SELECT rt_reviews.${name}(${args.map((_, i) => "$" + (i + 1)).join(",")}) AS result`, args);
  const queue = async (id, name) => (await call(staff, "casework_queue", [id, name, 1])).rows[0].result;
  async function checkMetric(id, queueName, pendingStatus = null) {
    const area = queueName === "authority" ? "authority" : "moderation";
    const { rows } = await staff.query("SELECT * FROM rt_reviews.queue_metrics($1,$2)", [id, area]);
    const metric = rows.find(row => row.metric === queueName);
    const visible = (await queue(id, queueName)).filter(item => item.status === pendingStatus);
    assert.equal(Number(metric.total), visible.length);
    return metric;
  }
  const feed = async () => (await call(admin, "public_building_feedback", [syntheticBin, 1])).rows[0].result;
  await assert.rejects(call(writer, "report_feedback", [reporterId, token, false, "privacy"]), { code: "RT011" });
  await call(staff, "moderate", [firstMod, revision, "approved", "policy_checked", true, true]);
  await admin.query('UPDATE rt_auth."user" SET "emailVerified"=false WHERE id=$1', [reporterId]);
  await assert.rejects(call(writer, "report_feedback", [reporterId, token, false, "privacy"]), { code: "42501" });
  await admin.query('UPDATE rt_auth."user" SET "emailVerified"=true WHERE id=$1', [reporterId]);
  await assert.rejects(call(staff, "casework_queue", [reporterId, "reports", 1]), { code: "42501" });
  await assert.rejects(writer.query("SELECT * FROM rt_reviews.feedback_reports"), { code: "42501" });
  await Promise.all([1, 2, 3].map(() => call(writer, "report_feedback", [reporterId, token, false, "privacy"])));
  assert.ok((await feed()).reviews.some(item => item.reportToken === token));
  const reports = await queue(firstMod, "reports");
  assert.ok((await checkMetric(firstMod, "reports")).oldest_at instanceof Date);
  assert.equal(reports.length, 1);
  assert.ok(!JSON.stringify(reports).includes(reporterId));
  await assert.rejects(call(staff, "decide_report", [firstMod, reports[0].id, "suspended", "inaccurate"]), { code: "22023" });
  await call(staff, "decide_report", [firstMod, reports[0].id, "suspended", "privacy"]);
  assert.ok(!(await feed()).reviews.some(item => item.reportToken === token));
  await assert.rejects(call(writer, "submit_appeal", [reporterId, review, "Not the author"]), { code: "42501" });
  await call(writer, "submit_appeal", [authorId, review, "Please review the decision independently."]);
  await assert.rejects(call(writer, "submit_appeal", [authorId, review, "Duplicate"]), { code: "RT011" });
  const [pending] = await queue(secondMod, "appeals");
  assert.equal((await queue(firstMod, "appeals")).length, 0);
  await checkMetric(firstMod, "appeals");
  await checkMetric(secondMod, "appeals");
  await assert.rejects(call(staff, "decide_appeal", [firstMod, pending.id, "overturned", "policy_checked", true]), { code: "42501" });
  const appeals = await Promise.allSettled([true, true].map(independent => call(staff, "decide_appeal",
    [secondMod, pending.id, "overturned", "policy_checked", independent])));
  assert.equal(appeals.filter(result => result.status === "fulfilled").length, 1);
  const restored = (await feed()).reviews.find(item => item.text === "Synthetic resident casework review");
  assert.ok(restored && restored.reportToken !== token);
  assert.ok((await admin.query("SELECT 1 FROM rt_reviews.rating_admissions WHERE review_id=$1", [review])).rowCount);

  await assert.rejects(call(writer, "submit_response", [representativeId, restored.reportToken, "Our official response"]), { code: "42501" });
  await call(writer, "request_authority", [representativeId, syntheticBin, "Synthetic Management Company"]);
  await assert.rejects(queue(firstMod, "authority"), { code: "42501" });
  const authorization = (await queue(operatorId, "authority")).find(item => item.applicant_email === representativeId + "@example.test");
  assert.ok((await checkMetric(operatorId, "authority", "pending")).oldest_at instanceof Date);
  assert.equal(authorization.status, "pending");
  await assert.rejects(call(staff, "decide_authority", [operatorId, authorization.id, "verified", false]), { code: "RT011" });
  await call(staff, "decide_authority", [operatorId, authorization.id, "verified", true]);
  await call(writer, "submit_response", [representativeId, restored.reportToken, "Our official synthetic response"]);
  assert.equal((await feed()).reviews.find(item => item.reportToken === restored.reportToken).response, null);
  const [response] = await queue(firstMod, "responses");
  await checkMetric(firstMod, "responses");
  await call(staff, "decide_response", [firstMod, response.id, "approved", "policy_checked"]);
  const published = (await feed()).reviews.find(item => item.reportToken === restored.reportToken).response;
  assert.equal(published.text, "Our official synthetic response");
  assert.notEqual(published.reportToken, response.id);
  await call(writer, "submit_response", [representativeId, restored.reportToken, "A revised synthetic response"]);
  assert.equal((await feed()).reviews.find(item => item.reportToken === restored.reportToken).response.text, published.text);
  const [editedResponse] = await queue(firstMod, "responses");
  await call(staff, "decide_response", [firstMod, editedResponse.id, "approved", "policy_checked"]);
  const edited = (await feed()).reviews.find(item => item.reportToken === restored.reportToken).response;
  assert.equal(edited.text, "A revised synthetic response");
  await call(writer, "report_feedback", [reporterId, edited.reportToken, true, "threats"]);
  const responseReport = (await queue(secondMod, "reports")).find(item => item.response);
  await call(staff, "decide_report", [secondMod, responseReport.id, "suspended", "threats"]);
  assert.equal((await feed()).reviews.find(item => item.reportToken === restored.reportToken).response, null);
  await call(writer, "submit_response", [representativeId, restored.reportToken, "A synthetic response before authority suspension"]);
  const [activeResponse] = await queue(firstMod, "responses");
  await call(staff, "decide_response", [firstMod, activeResponse.id, "approved", "policy_checked"]);
  await call(staff, "decide_authority", [operatorId, authorization.id, "suspended", false]);
  assert.equal((await feed()).reviews.find(item => item.reportToken === restored.reportToken).response, null);
  await assert.rejects(call(writer, "submit_response", [representativeId, restored.reportToken, "Our new response"]), { code: "42501" });
  await call(staff, "decide_authority", [operatorId, authorization.id, "verified", true]);
  await call(writer, "submit_response", [representativeId, restored.reportToken, "A synthetic response for restoration"]);
  const [beforeRestore] = await queue(firstMod, "responses");
  await call(staff, "decide_response", [firstMod, beforeRestore.id, "approved", "policy_checked"]);
  await admin.query(`INSERT INTO rt_reviews.feedback_reports(reporter,response_revision,category)
    SELECT $1,id,'spam' FROM rt_reviews.response_revisions WHERE id IN ($2,$3)`,
    [reporterId, response.id, activeResponse.id]);
  const liveResponse = (await feed()).reviews.find(item => item.reportToken === restored.reportToken).response;
  const concurrent = await Promise.allSettled([
    call(writer, "report_feedback", [reporterId, restored.reportToken, false, "privacy"]),
    call(writer, "report_feedback", [reporterId, liveResponse.reportToken, true, "privacy"]),
  ]);
  assert.equal(concurrent.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(concurrent.find(result => result.status === "rejected").reason.code, "RT013");
  const removal = (await admin.query("SELECT * FROM rt_reviews.response_removals WHERE revision_id=$1", [editedResponse.id])).rows[0];
  assert.equal(removal.employee, secondMod);
  assert.equal(removal.reason, "threats");
  await admin.query("SELECT rt_access.purge_identity($1)", [reporterId]);
  assert.equal((await admin.query("SELECT FROM rt_reviews.feedback_reports WHERE reporter=$1", [reporterId])).rowCount, 0);
  assert.deepEqual((await admin.query("SELECT * FROM rt_reviews.response_removals WHERE revision_id=$1", [editedResponse.id])).rows[0], removal);
  if (beforeRecovery) return;

  const otherReporter = await actor();
  await call(writer, "report_feedback", [otherReporter, liveResponse.reportToken, true, "privacy"]);
  const pendingReport = (await queue(firstMod, "reports")).find(item => item.response && item.status === null);
  assert.ok(pendingReport);
  await call(writer, "request_authority", [secondMod, syntheticBin, "Synthetic staff affiliation"]);
  const conflict = (await queue(operatorId, "authority")).find(item => item.organization === "Synthetic staff affiliation");
  const grantTransaction = await staff.connect();
  try {
    await grantTransaction.query("BEGIN");
    await call(grantTransaction, "decide_authority", [operatorId, conflict.id, "verified", true]);
    const listing = call(staff, "moderation_queue", [secondMod, "published", 1]);
    let waiting = false;
    for (let attempt = 0; attempt < 80 && !waiting; attempt++) {
      const sample = await admin.query(`SELECT FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event='advisory' AND query LIKE 'SELECT rt_reviews.moderation_queue(%'`);
      waiting = sample.rowCount > 0;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 25));
    }
    await grantTransaction.query("COMMIT");
    assert.ok(!(await listing).rows[0].result.some(item => item.review_id === review));
    assert.ok(waiting, "The queue must wait for the pending authority decision");
  } finally {
    await grantTransaction.query("ROLLBACK");
    grantTransaction.release();
  }
  await assert.rejects(call(staff, "moderation_history", [secondMod, review]), { code: "RT014" });
  await assert.rejects(call(staff, "moderate", [secondMod, revision, "rejected", "privacy", false, false]), { code: "RT014" });
  await assert.rejects(call(staff, "decide_appeal", [secondMod, pending.id, "upheld", "policy_applies", false]), { code: "RT014" });
  await assert.rejects(call(staff, "decide_response", [secondMod, beforeRestore.id, "rejected", "privacy"]), { code: "RT014" });
  await assert.rejects(call(staff, "decide_report", [secondMod, pendingReport.id, "dismissed", "no_violation"]), { code: "RT014" });
  assert.ok(!(await queue(secondMod, "reports")).some(item => item.id === pendingReport.id));
  assert.ok(!(await queue(secondMod, "appeals")).some(item => item.id === pending.id));
  assert.ok(!(await queue(secondMod, "responses")).some(item => item.id === beforeRestore.id));
  await checkMetric(secondMod, "reports");
  await checkMetric(secondMod, "appeals");
  await checkMetric(secondMod, "responses");
  await call(staff, "decide_authority", [operatorId, conflict.id, "revoked", false]);
  await assert.rejects(call(staff, "assert_staff_case_scope", [secondMod, review, "review"]), { code: "RT014" });

  const secondBuilding = (await admin.query("INSERT INTO public.buildings(source_name,retrieved_at) VALUES ('Synthetic',now()) RETURNING id")).rows[0].id;
  const relatedAdmin = await actor("admin");
  const applicant = await actor();
  const secondBin = "1000098";
  await admin.query(`INSERT INTO public.building_identifiers(building_id,identifier_type,identifier_value,source_name,retrieved_at,verified_at)
    VALUES ($1,'bin',$2,'Synthetic',now(),now())`, [secondBuilding, secondBin]);
  const authority = await admin.query(`INSERT INTO rt_reviews.management_authority(account_id,building_id,organization,status)
    VALUES ($1,$3,'Synthetic administrator','pending'),($2,$3,'Synthetic related application','pending'),
           ($2,$4,'Synthetic unrelated application','pending') RETURNING id`, [relatedAdmin, applicant, building, secondBuilding]);
  const [affiliation, relatedApplication, unrelatedApplication] = authority.rows.map(item => item.id);
  await admin.query("INSERT INTO rt_reviews.authority_events(authority_id,outcome) VALUES ($1,'pending')", [relatedApplication]);
  assert.ok((await queue(relatedAdmin, "authority")).some(item => item.id === relatedApplication && item.history.length));
  const beforeConflict = await checkMetric(relatedAdmin, "authority", "pending");
  const transaction = await staff.connect();
  let listingAfterLock;
  try {
    await transaction.query("BEGIN");
    await call(transaction, "decide_authority", [operatorId, affiliation, "verified", true]);
    listingAfterLock = queue(relatedAdmin, "authority");
    let waiting = false;
    for (let attempt = 0; attempt < 80 && !waiting; attempt++) {
      waiting = (await admin.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event='advisory' AND query LIKE 'SELECT rt_reviews.casework_queue(%'`)).rowCount > 0;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(waiting, "The authority queue must wait for a concurrent affiliation update");
    await transaction.query("COMMIT");
  } finally {
    await transaction.query("ROLLBACK");
    transaction.release();
  }
  for (const results of [await listingAfterLock, await queue(relatedAdmin, "authority")]) {
    assert.ok(!results.some(item => item.id === relatedApplication));
    assert.ok(results.some(item => item.id === unrelatedApplication));
  }
  assert.ok(BigInt((await checkMetric(relatedAdmin, "authority", "pending")).total) < BigInt(beforeConflict.total));
  await assert.rejects(call(staff, "decide_authority", [relatedAdmin, relatedApplication, "verified", true]), { code: "RT014" });
  await call(staff, "decide_authority", [operatorId, affiliation, "revoked", false]);
  await assert.rejects(call(staff, "assert_staff_case_scope", [relatedAdmin, relatedApplication, "authority"]), { code: "RT014" });
  assert.ok(!(await queue(relatedAdmin, "authority")).some(item => item.id === relatedApplication));
  await checkMetric(relatedAdmin, "authority", "pending");
  await call(staff, "decide_authority", [relatedAdmin, unrelatedApplication, "verified", true]);
  for (const id of [applicant, relatedAdmin]) await admin.query("SELECT rt_access.purge_identity($1)", [id]);

  const anotherClaim = (await admin.query("INSERT INTO rt_residency.claims(account_id,building_id,status) VALUES ($1,$2,'verified') RETURNING id",
    [authorId, secondBuilding])).rows[0].id;
  const otherRevision = (await call(writer, "submit_revision", [authorId, anotherClaim, "Synthetic review in another building", scores])).rows[0].result;
  await call(staff, "moderate", [secondMod, otherRevision, "approved", "policy_checked", true, true]);

  await admin.query("SELECT rt_access.replay_recovery('[]',now())");
  assert.equal((await admin.query("SELECT status FROM rt_reviews.management_authority WHERE id=$1", [authorization.id])).rows[0].status, "suspended");
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM rt_reviews.appeal_decisions WHERE appeal_id=$1", [pending.id])).rows[0].n, 1);
  assert.deepEqual((await admin.query("SELECT * FROM rt_reviews.response_removals WHERE revision_id=$1", [editedResponse.id])).rows[0], removal);
  assert.ok(!(await feed()).reviews.some(item => item.reportToken === restored.reportToken));
  const recoveryOperator = await actor("admin");
  await call(staff, "decide_authority", [recoveryOperator, authorization.id, "revoked", false]);
  await assert.rejects(call(staff, "decide_authority", [recoveryOperator, authorization.id, "verified", true]), { code: "RT011" });
  await admin.query("SELECT rt_access.purge_identity($1)", [representativeId]);
  assert.equal((await admin.query("SELECT FROM rt_reviews.management_authority WHERE id=$1", [authorization.id])).rowCount, 0);
  await admin.query("SELECT rt_access.purge_identity($1)", [authorId]);
  assert.equal((await admin.query("SELECT FROM rt_reviews.review_appeals WHERE id=$1", [pending.id])).rowCount, 0);
}
