import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { syntheticBin } from "./residency-integration.mjs";

export async function checkPublicBuildingFeedback(t, admin, page, origin) {
  const url = `${origin}/buildings/${syntheticBin}`;
  const fixtures = [];
  async function publish(text, number, rated = true, showMonth = true) {
    const author = randomUUID();
    const email = author + "@example.test";
    const scores = rated ? [4, 4, 4, 4, 4, ...Array(11).fill(null)] : Array(16).fill(null);
    fixtures.push(author);
    await admin.query(`INSERT INTO rt_auth."user"(id,name,email,"emailVerified")
      VALUES ($1,'Synthetic Private Profile',$2,true)`, [author, email]);
    await admin.query(`INSERT INTO rt_auth.session(id,token,"userId","expiresAt","updatedAt")
      VALUES ($1,$1,$1,now()+interval '1 hour',now())`, [author]);
    const claim = (await admin.query(`INSERT INTO rt_residency.claims(account_id,building_id,status)
      SELECT $1,building_id,'verified' FROM public.building_identifiers
      WHERE identifier_type='bin' AND identifier_value=$2 RETURNING id`, [author, syntheticBin])).rows[0].id;
    const revision = (await admin.query("SELECT rt_reviews.submit_revision($1,$2,$3,$4::smallint[]) AS id",
      [author, claim, text, scores])).rows[0].id;
    const review = (await admin.query(`WITH decision AS (
      INSERT INTO rt_reviews.moderation_decisions(review_id,revision_id,outcome,reason_code)
      SELECT review_id,id,'approved','policy_checked' FROM rt_reviews.revisions WHERE id=$1 RETURNING *
    ) INSERT INTO rt_reviews.publications(review_id,revision_id,decision_id,show_month,published_at)
      SELECT review_id,revision_id,id,$2,'2026-06-17T12:34:56Z'::timestamptz + $3 * interval '1 minute'
      FROM decision RETURNING review_id`, [revision, showMonth, number])).rows[0].review_id;
    if (rated) await admin.query(`WITH member AS (
      INSERT INTO rt_reviews.independence_groups(building_id)
      SELECT building_id FROM rt_reviews.reviews WHERE id=$1 RETURNING id,building_id
    ), linked AS (
      INSERT INTO rt_reviews.independence_members(review_id,building_id,group_id)
      SELECT $1,building_id,id FROM member RETURNING *
    ) INSERT INTO rt_reviews.rating_admissions(review_id,building_id,group_id) SELECT review_id,building_id,group_id FROM linked`, [review]);
    return { author, email, claim, review, revision };
  }

  const textOnly = "Synthetic text-only feedback <script>plain text</script>.";
  const read = async (target = url, headers = {}) => {
    const response = await page.request.get(target, { headers, timeout: 30000 });
    assert.equal(response.status(), 200);
    assert.match(response.headers()["cache-control"], /no-store/);
    return { body: await response.text(), headers: response.headers() };
  };
  try {
    assert.match((await read()).body, /No resident reviews yet/);
    const text = await publish(textOnly, 0, false, false);
    const authors = [];
    for (let index = 1; index <= 4; index++) authors.push(await publish("Synthetic visible review " + index, index));
    const unsafe = "Synthetic protected contact secret-contact@example.test Apt 72C";
    const hidden = await publish(unsafe, 40);
    const under = (await read()).body;
    assert.match(under, /Not enough reviews/);
    assert.match(under, /Synthetic text-only feedback/);
    assert.doesNotMatch(under, /June 2026|<script>plain text<\/script>|secret-contact@example\.test|5–9/);
    for (let index = 5; index <= 11; index++) authors.push(await publish("Synthetic visible review " + index, index));
    await page.goto(url);
    await page.getByRole("heading", { name: "Official building details" }).waitFor();
    await page.getByRole("link", { name: "Verify residency" }).waitFor();
    await page.getByRole("heading", { name: "Resident reviews" }).waitFor();
    assert.equal(await page.getByRole("article").count(), 10);
    assert.match(await page.getByRole("article").first().textContent(), /Synthetic visible review 11/);
    assert.equal(await page.getByRole("article").first().locator("time").getAttribute("datetime"), "2026-06");
    assert.equal(await page.getByText("4.0 / 5", { exact: true }).count(), 6);
    assert.equal(await page.getByText("10–24 responses", { exact: true }).count(), 6);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const html = await read();
    const rsc = await read(url, { RSC: "1" });
    assert.match(rsc.headers["content-type"], /text\/x-component/);
    for (const response of [html, rsc]) {
      assert.match(response.body, /Synthetic visible review 11/);
      for (const secret of [text.author, text.email, text.claim, text.review, text.revision, hidden.email,
        "Synthetic Private Profile", "secret-contact@example.test", "72C", "12:34:56", "policy_checked"]) {
        assert.ok(!response.body.includes(secret), `Private fixture leaked: ${secret}`);
        assert.ok(!JSON.stringify(response.headers).includes(secret));
      }
    }
    await page.getByRole("link", { name: "Next reviews" }).click();
    await page.getByText(textOnly, { exact: true }).waitFor();
    assert.equal(await page.getByRole("article").count(), 2);
    assert.equal(await page.getByRole("link", { name: "Next reviews" }).count(), 0);
    assert.equal(await page.getByRole("link", { name: "Previous reviews" }).count(), 1);

    // Exercise the read path at increasing simultaneous HTTPS request counts.
    for (const concurrency of [1, 5, 10, 25, 50]) {
      const start = performance.now();
      const durations = await Promise.all(Array.from({ length: concurrency }, async () => {
        const requestStart = performance.now();
        assert.match((await read()).body, /Synthetic visible review 11/);
        return performance.now() - requestStart;
      }));
      durations.sort((a, b) => a - b);
      t.diagnostic(`Public building page: ${concurrency} concurrent, p95 ${durations[Math.ceil(concurrency * 0.95) - 1].toFixed(1)} ms, batch ${(performance.now() - start).toFixed(1)} ms`);
    }

    await admin.query("DELETE FROM rt_reviews.publications WHERE review_id=$1", [authors[10].review]);
    await admin.query("UPDATE rt_residency.claims SET status='revoked' WHERE id=$1", [authors[9].claim]);
    await admin.query("SELECT rt_access.purge_identity($1)", [authors[8].author]);
    await page.goto(url);
    await page.getByText("5–9 responses", { exact: true }).first().waitFor();
    for (const number of [11, 10, 9]) {
      assert.equal(await page.getByText("Synthetic visible review " + number, { exact: true }).count(), 0);
    }

    await admin.query("REVOKE EXECUTE ON FUNCTION rt_reviews.public_building_feedback(text,integer) FROM renttruth_rating_reader");
    try {
      const degraded = (await read()).body;
      assert.match(degraded, /Resident reviews and ratings are temporarily unavailable/);
      assert.match(degraded, /Official building details/);
      assert.doesNotMatch(degraded, /Synthetic visible review/);
    } finally {
      await admin.query("GRANT EXECUTE ON FUNCTION rt_reviews.public_building_feedback(text,integer) TO renttruth_rating_reader");
    }
  } finally {
    await admin.query('DELETE FROM rt_auth."user" WHERE id=ANY($1::text[])', [fixtures]);
  }
}
