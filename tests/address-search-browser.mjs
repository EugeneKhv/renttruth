import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { checkFinalUi } from "./ui-acceptance-browser.mjs";

const widths = [375, 768, 1024, 1440, 1920];
const query = "37-12 Synthetic Avenue";
const matches = [
  { bin: "1000099", address: query + ", Queens", housing: "registered" },
  { bin: "1000098", address: query + ", Brooklyn", housing: "unknown" },
];
const suggestions = { kind: "matches", matches };
const empty = { kind: "empty", matches: [] };
const autocomplete = "**/api/address-autocomplete";
const exact = "**/api/building-search";

async function screenshot(page, state) {
  const directory = process.env.RENTTRUTH_UI_SEARCH_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: join(directory, state + "-" + page.viewportSize().width + ".png"),
    fullPage: true,
    animations: "disabled",
  });
}

function controls(page) {
  const search = page.getByRole("search");
  return {
    search,
    input: search.getByRole("combobox"),
    status: search.getByRole("status"),
    option: search.getByRole("option"),
    submit: search.getByRole("button", { name: "Find a building" }),
  };
}

async function reloadSearch(page, origin) {
  await page.goto(origin, { waitUntil: "networkidle" });
}

async function checkKeyboardAndFailures(page, origin) {
  const { search, input, status, option, submit } = controls(page);
  const outside = page.getByRole("link", { name: "Back to top", exact: true });
  await page.route(autocomplete, route => route.fulfill({ json: suggestions }));
  const submissions = [];
  await page.route(exact, async route => {
    const { address } = route.request().postDataJSON();
    submissions.push(address);
    if (address === "Unreachable address") await route.abort("failed");
    else if (address === "Overloaded address") await route.fulfill({ status: 429, body: "Slow down" });
    else if (address === "Unavailable address") await route.fulfill({ status: 503, body: "Unavailable" });
    else await route.fulfill({ json: address === query ? { kind: "ambiguous", matches } : empty });
  });

  async function showOptions() {
    await input.fill("");
    await input.fill(query);
    await option.last().waitFor();
  }

  async function assertClosed() {
    assert.equal(await input.getAttribute("aria-expanded"), "false");
    assert.equal(await input.getAttribute("aria-controls"), null);
    assert.equal(await input.getAttribute("aria-activedescendant"), null);
    assert.equal(await option.count(), 0);
  }

  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await reloadSearch(page, origin);
    await assertClosed();
    await showOptions();
    assert.equal(await input.getAttribute("aria-controls"), await search.getByRole("listbox").getAttribute("id"));
    assert.equal(await status.textContent(), "2 address suggestions available.");
    await input.press("ArrowDown");
    assert.equal(await input.getAttribute("aria-activedescendant"), "address-option-1000099");
    assert.equal(await input.evaluate(element => getComputedStyle(element).outlineStyle), "solid");
    await screenshot(page, "search_suggestions");
    await input.press("ArrowUp");
    assert.equal(await input.getAttribute("aria-activedescendant"), "address-option-1000098");
    assert.equal(await option.last().getAttribute("aria-selected"), "true");
    await input.press("Escape");
    await assertClosed();
    assert.equal(await input.inputValue(), query);

    await showOptions();
    await input.press("Tab");
    await assertClosed();
    assert.equal(await submit.evaluate(button => document.activeElement === button), true);

    await showOptions();
    await outside.focus();
    await assertClosed();
    await showOptions();
    await page.getByRole("heading", { level: 1 }).click();
    await assertClosed();

    await showOptions();
    await input.press("Enter");
    await search.getByText("2 matching buildings. Choose a building.", { exact: true }).waitFor();
    assert.equal(await search.getByRole("list", { name: "Matching buildings" }).getByRole("link").count(), 2);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await input.fill("No such address");
    await submit.click();
    await search.getByText(/No published building matches this address/).waitFor();
    await screenshot(page, "search_empty");

    await input.fill("Unavailable address");
    await submit.click();
    await search.getByText(/The building catalog is temporarily unavailable/).waitFor();
    assert.equal(await input.inputValue(), "Unavailable address");
    await screenshot(page, "search_unavailable");

    await showOptions();
    await input.press("ArrowDown");
    await input.press("Enter");
    await page.waitForURL(origin + "/buildings/" + matches[0].bin);
  }

  await reloadSearch(page, origin);
  await input.fill("Overloaded address");
  await input.press("Enter");
  await search.getByText(/Search is busy/).waitFor();
  assert.equal(await input.inputValue(), "Overloaded address");
  await input.fill("Unreachable address");
  await input.press("Enter");
  await search.getByText(/The building catalog is temporarily unavailable/).waitFor();
  assert.equal(await input.inputValue(), "Unreachable address");
  assert.deepEqual(submissions.slice(-2), ["Overloaded address", "Unreachable address"]);
}

async function checkLateReplies(page, origin) {
  await reloadSearch(page, origin);
  let markStarted;
  let releaseRequest;
  const started = new Promise(resolve => { markStarted = resolve; });
  const hold = new Promise(resolve => { releaseRequest = resolve; });
  await page.route(autocomplete, async route => {
    markStarted();
    await hold;
    await route.fulfill({ json: suggestions }).catch(() => {});
  });
  const { input } = controls(page);
  try {
    await input.fill("Cancel the network request");
    await started;
    const aborted = page.waitForEvent("requestfailed", request => request.url().endsWith("/api/address-autocomplete"));
    await input.press("Escape");
    assert.match((await aborted).failure().errorText, /ERR_ABORTED/);
  } finally {
    releaseRequest();
    await page.unrouteAll({ behavior: "wait" });
  }

  // Model a response that still arrives after the client tried to cancel it.
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = (url, init) => url === "/api/address-autocomplete"
      ? fetch(url, { ...init, signal: undefined }) : fetch(url, init);
  });
  await reloadSearch(page, origin);
  const { search, status, option, submit } = controls(page);
  const held = new Map();
  await page.route(autocomplete, async route => {
    const { query } = route.request().postDataJSON();
    if (query.startsWith("Held")) await new Promise(resolve => held.set(query, resolve));
    if (query === "Suggestions busy") await route.fulfill({ status: 429, body: "Slow down" });
    else if (query === "Suggestions offline") await route.abort("failed");
    else if (query === "No suggestions") await route.fulfill({ json: empty });
    else await route.fulfill({ json: suggestions });
  });
  async function awaitHeld(query) {
    await input.fill(query);
    for (let attempt = 0; attempt < 60 && !held.has(query); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(held.has(query), "Expected a request for " + query);
  }
  async function release(query) {
    const response = page.waitForResponse(response =>
      response.url().endsWith("/api/address-autocomplete") && response.request().postDataJSON().query === query);
    held.get(query)();
    held.delete(query);
    await (await response).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }

  let releaseSearch;
  let submits = 0;
  let markSearchStarted;
  const searchStarted = new Promise(resolve => { markSearchStarted = resolve; });
  await page.route(exact, async route => {
    submits++;
    await new Promise(resolve => {
      releaseSearch = resolve;
      markSearchStarted();
    });
    await route.fulfill({ json: empty });
  });

  try {
    for (const [name, dismiss] of [
      ["Held escape", () => input.press("Escape")],
      ["Held pointer", () => page.getByRole("heading", { level: 1 }).click()],
      ["Held focus", () => page.getByRole("link", { name: "Back to top", exact: true }).focus()],
    ]) {
      await awaitHeld(name);
      await dismiss();
      await release(name);
      assert.equal(await option.count(), 0);
      assert.equal(await status.textContent(), "");
    }
    await awaitHeld("Held old address");
    await input.fill(query);
    await option.last().waitFor();
    await input.press("ArrowDown");
    await release("Held old address");
    assert.equal(await input.getAttribute("aria-activedescendant"), "address-option-1000099");

    await awaitHeld("Held during search");
    await search.evaluate(form => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await searchStarted;
    await release("Held during search");
    assert.equal(await status.textContent(), "Searching published buildings…");
    assert.equal(await option.count(), 0);
    assert.equal(await submit.isDisabled(), true);
    assert.equal(submits, 1);
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await screenshot(page, "search_pending_race");
    }
    releaseSearch();
    await search.getByText(/No published building matches this address/).waitFor();
    assert.equal(await input.inputValue(), "Held during search");

    for (const [value, expected] of [
      ["Suggestions busy", /Address suggestions are busy/],
      ["Suggestions offline", /Address suggestions are temporarily unavailable/],
      ["No suggestions", /No address suggestions/],
    ]) {
      await input.fill(value);
      await search.getByText(expected).waitFor();
      assert.equal(await input.inputValue(), value);
      assert.equal(await option.count(), 0);
    }
  } finally {
    for (const finish of held.values()) finish();
    releaseSearch?.();
  }
}

async function checkPointerAndTouch(browser, origin) {
  for (const hasTouch of [false, true]) {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true, hasTouch, isMobile: hasTouch, viewport: { width: 375, height: 900 },
    });
    try {
      const page = await context.newPage();
      await page.route(autocomplete, route => route.fulfill({ json: suggestions }));
      await reloadSearch(page, origin + "/#write-review");
      const { input, option } = controls(page);
      if (hasTouch) {
        await input.tap();
        await input.fill(query);
        await option.first().tap();
      } else {
        await input.fill(query);
        await option.first().click();
      }
      await page.waitForURL(origin + "/account/reviews/" + matches[0].bin);
    } finally {
      await context.close();
    }
  }
}

export async function checkAddressSearchBrowser(browser, origin) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 375, height: 900 } });
  try {
    context.setDefaultTimeout(10_000);
    await checkKeyboardAndFailures(await context.newPage(), origin);
    await checkLateReplies(await context.newPage(), origin);
    await checkPointerAndTouch(browser, origin);
    const narrow = await context.newPage();
    await narrow.setViewportSize({ width: 375, height: 667 });
    await narrow.emulateMedia({ reducedMotion: "reduce" });
    const eightMatches = Array.from({ length: 8 }, (_, index) => ({
      bin: String(1000020 + index), address: (index + 1) + " Synthetic Avenue, Queens",
    }));
    await narrow.route(autocomplete, route => route.fulfill({ json: { kind: "matches", matches: eightMatches } }));
    await reloadSearch(narrow, origin);
    const { input: field, option: row } = controls(narrow);
    await field.fill(query);
    await row.last().waitFor();
    for (const [key, index] of [["ArrowDown", 0], ["ArrowUp", 7], ["ArrowDown", 0]]) {
      await field.press(key);
      assert.equal(await field.getAttribute("aria-activedescendant"), "address-option-" + eightMatches[index].bin);
      assert.equal(await field.evaluate(element => document.activeElement === element), true);
      assert.equal(await row.nth(index).evaluate(element => {
        const { top, bottom } = element.getBoundingClientRect();
        const list = element.closest('[role="listbox"]').getBoundingClientRect();
        // Chromium rounds its scroll offset to a whole CSS pixel.
        return top >= Math.max(0, list.top) - 1 && bottom <= Math.min(innerHeight, list.bottom) + 1;
      }), true, "active suggestion remains visible after " + key);
    }
    if (process.env.RENTTRUTH_UI_FINAL_DIR) {
      const auditPage = await context.newPage();
      await auditPage.route(autocomplete, route => route.fulfill({ json: suggestions }));
      await reloadSearch(auditPage, origin);
      const { input, option } = controls(auditPage);
      await input.fill(query);
      await option.last().waitFor();
      await input.press("ArrowDown");
      await checkFinalUi(auditPage, "search_suggestions");
    }
  } finally {
    await context.close();
  }
}
