import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { checkFinalUi } from "./ui-acceptance-browser.mjs";

export async function checkStage3Widths(page, name, verify = async () => {}) {
  if (process.env.RENTTRUTH_UI_FINAL_DIR) {
    return checkFinalUi(page, name, { verify, audit: /^(building_empty|building_ratings|building_feedback_unavailable|missing|representative_reply)$/.test(name) });
  }
  const viewport = page.viewportSize();
  const directory = process.env.RENTTRUTH_UI_STAGE3_SCREENSHOTS;
  if (directory) await mkdir(directory, { recursive: true });
  try {
    for (const width of [375, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await verify();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name + " at " + width);
      if (directory) await page.screenshot({ path: join(directory, name + "-" + width + ".png"), fullPage: true, animations: "disabled" });
    }
  } finally {
    if (viewport) await page.setViewportSize(viewport);
  }
}

export async function checkManagementStates(page, admin, origin) {
  const target = page.url();
  const { id, account_id: account, building_id: building } = (await admin.query(
    "SELECT id,account_id,building_id FROM rt_reviews.management_authority WHERE organization='Synthetic Management Company'",
  )).rows[0];
  const composer = page.getByRole("button", { name: "Submit response for moderation" });
  const request = page.getByRole("button", { name: "Request verification" });
  const review = new URL(target).searchParams.get("review");
  const responseText = "Synthetic official response for interface acceptance.";
  const setStatus = status => admin.query("UPDATE rt_reviews.management_authority SET status=$2 WHERE id=$1", [id, status]);
  async function checkClosed(label, name) {
    await page.getByText(label, { exact: true }).waitFor();
    await checkStage3Widths(page, name, async () => {
      assert.equal(await composer.count(), 0);
      assert.equal(await request.count(), 0);
    });
    const response = await page.request.post(origin + "/api/reviews/management-response", {
      headers: { Origin: origin }, data: { target: review, text: responseText },
    });
    assert.equal(response.status(), 403);
  }

  try {
    await checkClosed("Pending review", "management_pending");
    await setStatus("revoked");
    await page.reload();
    await checkClosed("Declined", "management_declined");
    await setStatus("verified");
    await page.reload();
    await composer.waitFor();
    assert.match(await page.getByRole("heading", { level: 2 }).first().textContent(), /Official response/);
    assert.equal(await request.count(), 0);
    await checkStage3Widths(page, "representative_reply");
    await page.getByLabel("Public response").fill(responseText);
    await composer.click();
    await page.getByText(responseText, { exact: true }).waitFor();
    await page.getByText(/Awaiting moderation/).waitFor();
    await checkStage3Widths(page, "representative_reply_pending");
    const publicPage = await page.request.get(origin + "/buildings/" + new URL(target).searchParams.get("bin"));
    assert.ok(!(await publicPage.text()).includes(responseText));

    await page.goto(origin + "/account/management");
    await page.getByRole("link", { name: /Read reviews for building/ }).waitFor();
    const summary = page.getByText("Request authority for another building", { exact: true });
    await summary.focus();
    await page.keyboard.press("Enter");
    assert.equal(await request.isVisible(), true);
    await page.keyboard.press("Space");
    assert.equal(await request.isVisible(), false);

    await setStatus("suspended");
    await page.goto(target);
    await checkClosed("Suspended", "management_suspended");
    await setStatus("revoked");
    await page.reload();
    await checkClosed("Revoked", "management_revoked");
  } finally {
    await admin.query("DELETE FROM rt_reviews.response_revisions WHERE authority_id=$1", [id]);
    await admin.query("DELETE FROM rt_reviews.staff_building_conflicts WHERE account_id=$1 AND building_id=$2", [account, building]);
    await setStatus("pending");
  }
}
