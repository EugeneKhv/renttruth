import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { syntheticBin } from "./residency-integration.mjs";
import { checkStage3Widths } from "./ui-stage3-browser.mjs";

export async function checkPublicBuildingFeedback(t, admin, page, origin) {
  const url = `${origin}/buildings/${syntheticBin}`;
  const fixtures = [];
  async function publish(text, number, rated = true, showMonth = true, full = false) {
    const author = randomUUID();
    const email = author + "@example.test";
    const scores = full ? Array(16).fill(4) : rated ? [4, 4, 4, 4, 4, ...Array(11).fill(null)] : Array(16).fill(null);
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
    for (const [path, name] of [["/ui-stage3-missing", "missing"], ["/buildings/1700098", "building_missing"], ["/buildings/1700099", "building_not_recorded"]]) {
      const response = await page.goto(origin + path);
      assert.equal(response.status(), 404);
      await page.getByRole("heading", { name: "Page not found" }).waitFor();
      assert.equal(await page.getByRole("link", { name: "Back to RentInside" }).getAttribute("href"), "/");
      assert.equal(await page.getByRole("link", { name: "Find a building" }).getAttribute("href"), "/#building-address");
      assert.doesNotMatch(await response.text(), /Synthetic unpublished fixture/);
      await checkStage3Widths(page, name);
    }
    await page.getByRole("link", { name: "Find a building" }).click();
    await page.waitForURL(origin + "/#building-address");
    assert.match((await read()).body, /No resident reviews yet/);
    await page.goto(url);
    await page.getByText("No resident reviews yet.").waitFor();
    const rating = page.getByRole("region", { name: "Building rating" });
    const categoryToggle = rating.getByText("All 16 rating categories", { exact: true });
    const visible = text => rating.getByText(text, { exact: true }).filter({ visible: true });
    assert.equal(await page.getByText(/Other recorded addresses/).count(), 0);
    assert.equal(await visible("Not enough reviews").count(), 0);
    assert.equal(await visible("0.0 / 5").count(), 0);
    await checkStage3Widths(page, "building_empty");
    await categoryToggle.focus();
    await page.keyboard.press("Enter");
    assert.equal(await visible("Not enough reviews").count(), 16);
    assert.equal(await categoryToggle.evaluate(element => getComputedStyle(element).outlineStyle), "solid");
    await page.keyboard.press("Space");
    assert.equal(await visible("Not enough reviews").count(), 0);
    const reviewsLink = page.getByRole("link", { name: "Read resident reviews" });
    await reviewsLink.focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(url + "#resident-reviews");
    await page.getByRole("link", { name: "Official building details" }).click();
    await page.waitForURL(url + "#building-record");
    await page.getByRole("heading", { name: "Data sources" }).waitFor();
    await page.getByRole("link", { name: "NYC PAD" }).waitFor();

    const attestation = (await admin.query(`SELECT building_id,expected_addresses,verified_address_count
      FROM catalog_import.building_publication_evidence WHERE bin=$1`, [syntheticBin])).rows[0];
    const added = (await admin.query(`INSERT INTO public.building_addresses
      (building_id,borough_code,house_number,street_name,postal_code,is_primary,source_name,retrieved_at)
      VALUES ($1,1,'998','Synthetic Side Way','10001',false,'NYC PAD (bc8t-ecyu)',now()) RETURNING id`,
    [attestation.building_id])).rows[0].id;
    try {
      await admin.query(`UPDATE catalog_import.building_publication_evidence e
        SET verified_address_count=2,expected_addresses=(SELECT jsonb_agg(jsonb_build_object(
          'boroughCode',a.borough_code,'houseNumber',a.house_number,'streetName',a.street_name,'postalCode',a.postal_code,
          'sourceName',a.source_name,'sourceRecordId',a.source_record_id,'sourceUpdatedAt',a.source_updated_at)
          ORDER BY a.borough_code,a.normalized_house_number,a.normalized_street_name,a.postal_code NULLS LAST,a.id)
          FROM public.building_addresses a WHERE a.building_id=e.building_id)
        WHERE e.building_id=$1`, [attestation.building_id]);
      await page.goto(url);
      await page.getByText(/Other recorded addresses: 998 Synthetic Side Way/).waitFor();
      await checkStage3Widths(page, "building_multiple");
    } finally {
      await admin.query("DELETE FROM public.building_addresses WHERE id=$1", [added]);
      await admin.query(`UPDATE catalog_import.building_publication_evidence SET expected_addresses=$2,verified_address_count=$3
        WHERE building_id=$1`, [attestation.building_id, JSON.stringify(attestation.expected_addresses), attestation.verified_address_count]);
    }

    await admin.query("REVOKE SELECT ON public.catalog_public_building_profiles FROM renttruth_catalog_reader");
    try {
      await page.goto(url);
      await page.getByRole("heading", { name: "Building details unavailable" }).waitFor();
      assert.doesNotMatch(await page.locator("main").textContent(), /42501|catalog_public_building_profiles/);
      await checkStage3Widths(page, "building_catalog_unavailable");
    } finally {
      await admin.query("GRANT SELECT ON public.catalog_public_building_profiles TO renttruth_catalog_reader");
    }

    const text = await publish(textOnly, 0, false, false);
    const authors = [];
    for (let index = 1; index <= 4; index++) authors.push(await publish("Synthetic visible review " + index, index));
    const unsafe = "Synthetic protected contact secret-contact@example.test Apt 72C";
    const hidden = await publish(unsafe, 40);
    const under = (await read()).body;
    assert.match(under, /Not enough reviews/);
    assert.match(under, /Synthetic text-only feedback/);
    await page.goto(url);
    await page.getByText(textOnly, { exact: true }).waitFor();
    assert.equal(await visible("0.0 / 5").count(), 0);
    await checkStage3Widths(page, "building_under_threshold");
    assert.doesNotMatch(under, /June 2026|<script>plain text<\/script>|secret-contact@example\.test|5–9/);
    for (let index = 5; index <= 11; index++) authors.push(await publish("Synthetic visible review " + index, index));
    await page.goto(url);
    await page.getByRole("heading", { name: "Official building details" }).waitFor();
    await page.getByRole("link", { name: "Verify residency" }).waitFor();
    await page.getByRole("heading", { name: "Resident reviews" }).waitFor();
    assert.equal(await page.getByRole("article").count(), 10);
    assert.match(await page.getByRole("article").first().textContent(), /Synthetic visible review 11/);
    assert.equal(await page.getByRole("article").first().locator("time").getAttribute("datetime"), "2026-06");
    assert.equal(await visible("4.0 / 5").count(), 6);
    assert.equal(await visible("10–24 responses").count(), 6);
    await checkStage3Widths(page, "building_ratings");
    await categoryToggle.focus();
    await page.keyboard.press("Enter");
    assert.equal(await visible("4.0 / 5").count(), 6);
    assert.equal(await visible("Not enough reviews").count(), 11);
    await page.keyboard.press("Space");
    assert.equal(await visible("Not enough reviews").count(), 0);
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
      await page.goto(url);
      await page.getByRole("status").getByText(/Resident reviews and ratings are temporarily unavailable/).waitFor();
      await checkStage3Widths(page, "building_feedback_unavailable");
    } finally {
      await admin.query("GRANT EXECUTE ON FUNCTION rt_reviews.public_building_feedback(text,integer) TO renttruth_rating_reader");
    }
    for (let index = 1; index <= 5; index++) await publish("Synthetic full rating review " + index, index + 50, true, false, true);
    await page.goto(url);
    await rating.getByText("All 16 rating categories", { exact: true }).waitFor();
    await checkStage3Widths(page, "building_full_ratings", async () => {
      assert.equal(await visible("4.0 / 5").count(), 17);
      assert.equal(await visible("Not enough reviews").count(), 0);
    });
  } finally {
    await admin.query('DELETE FROM rt_auth."user" WHERE id=ANY($1::text[])', [fixtures]);
  }
}
