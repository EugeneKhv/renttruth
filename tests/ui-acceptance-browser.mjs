import assert from "node:assert/strict";
import { appendFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const widths = [375, 768, 1024, 1440, 1920];
const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const violations = [];

export function assertFinalUiAccessibility() {
  assert.deepEqual(violations.splice(0), [], "Axe accessibility findings");
}

export async function checkFinalUi(page, name, { audit = true, verify = async () => {} } = {}) {
  const directory = process.env.RENTTRUTH_UI_FINAL_DIR;
  const viewport = page.viewportSize();
  if (directory) await mkdir(directory, { recursive: true });
  try {
    await page.locator("main h1").waitFor();
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await verify();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, name + " at " + width);
      if (directory) await page.screenshot({
        path: join(directory, name + "-" + width + ".png"), fullPage: true, animations: "disabled",
      });
      if (!audit || ![375, 1440].includes(width)) continue;
      if (!await page.evaluate(() => Boolean(window.axe))) await page.addScriptTag({ path: axePath });
      const result = await page.evaluate(async tags => {
        const result = await window.axe.run(document, { runOnly: { type: "tag", values: tags } });
        return {
          violations: result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) })),
          incomplete: result.incomplete.map(({ id }) => id),
        };
      }, wcag);
      if (directory) await appendFile(join(directory, "..", "accessibility.jsonl"), JSON.stringify({ name, width, ...result }) + "\n");
      if (result.violations.length) violations.push({ name, width, violations: result.violations });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const fitsAt200Percent = await page.evaluate(() => {
      const root = document.documentElement;
      const previous = root.style.zoom;
      root.style.zoom = "2";
      const fits = root.scrollWidth <= innerWidth;
      root.style.zoom = previous;
      return fits;
    });
    assert.equal(fitsAt200Percent, true, name + " at 200% CSS zoom");
  } finally {
    if (viewport) await page.setViewportSize(viewport);
  }
}

export async function checkPublicUi(browser, origin) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true, viewport: { width: 375, height: 900 }, reducedMotion: "reduce",
  });
  try {
    const page = await context.newPage();
    const policyMessages = [];
    page.on("console", message => { if (/content security policy/i.test(message.text())) policyMessages.push(message.text()); });
    const home = await page.goto(origin);
    assert.match(home.headers()["content-security-policy"] ?? "", /default-src/, "the production CSP is served with the page");
    const main = page.getByRole("main");
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to main content" });
    assert.equal(await skip.evaluate(link => document.activeElement === link && getComputedStyle(link).position === "fixed"), true);
    await page.keyboard.press("Enter");
    assert.equal(await main.evaluate(content => document.activeElement === content), true);
    assert.equal(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches
      && parseFloat(getComputedStyle(document.body).transitionDuration) < 0.001), true);
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Building search" }).click();
    await page.waitForURL(origin + "/#building-address");
    await checkFinalUi(page, "home");

    for (const [path, name, title] of [
      ["/sign-up", "signup", "Create an account | RentInside"],
      ["/sign-in", "signin", "Sign In | RentInside"],
      ["/forgot-password", "forgot", "Forgot Password | RentInside"],
    ]) {
      const response = await page.goto(origin + path);
      assert.equal(response.status(), 200);
      assert.equal(await page.title(), title);
      assert.equal(await page.getByRole("banner").count(), 1);
      assert.equal(await page.getByRole("contentinfo").count(), 1);
      await checkFinalUi(page, name);
    }
    assertFinalUiAccessibility();
    assert.deepEqual(policyMessages, [], "the page and its scripts, styles and map do not violate the CSP");
  } finally {
    await context.close();
  }
}
