import type { Page } from "@playwright/test";
import { db, expect, openJob, row, signIn, test } from "./support/fixtures";

test.describe("board", () => {
  test("lists each job once, with every unit paged to it", async ({ page }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toHaveCount(1);
    await expect(openJob(page, "900002")).toBeVisible();
    for (const unit of ["STSUTTO1", "STGUNDA1", "STBYWON7"]) {
      await expect(page.getByText(unit, { exact: true })).toBeVisible();
    }
  });

  test("a job opens its card, with its messages, and closes again", async ({ page }) => {
    await signIn(page);
    await openJob(page, "26-900001").click();
    const card = page.getByRole("dialog", { name: "Incident 26-900001" });
    await expect(card).toBeVisible();
    // The messages, once loaded, name the unit too.
    await expect(card.getByRole("tabpanel", { name: "Details" }).getByText("STGUNDA1", { exact: true })).toBeVisible();
    await card.getByRole("tab", { name: /Messages/ }).click();
    await expect(card.getByText(/2 STBYWON7 - 26-900001/)).toBeVisible();
    await card.getByRole("button", { name: "Close" }).click();
    await expect(card).toBeHidden();
  });

  test("a notification link opens its job's card", async ({ page }) => {
    await signIn(page);
    await expect(openJob(page, "900002")).toBeVisible();
    await page.goto("/?incident=900002");
    await expect(page.getByRole("dialog", { name: "Incident 900002" })).toBeVisible();
  });

  test("a page arrives over the live socket, without waiting for the poll", async ({ page }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    // By title: the word itself is clipped at phone widths.
    await expect(page.getByTitle(/^Connected/)).toBeVisible();
    await db.page(row("26-900003", "STHALL1", { received_at: new Date().toISOString() }));
    // The fallback poll is every 30 seconds, so arriving inside 5 is the socket.
    await expect(openJob(page, "26-900003")).toBeVisible({ timeout: 5_000 });
  });

  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    test(`a new job drops into place, with motion: ${reducedMotion}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion });
      // The drop is over in under half a second, so note it as it starts.
      await page.addInitScript(() => {
        const drops: Record<string, string> = {};
        Object.assign(window, { drops });
        const animate = Element.prototype.animate;
        Element.prototype.animate = function (frames, options) {
          const job = (this as HTMLElement).dataset?.job;
          if (job && Array.isArray(frames)) drops[job] = String(frames[0].transform);
          return animate.call(this, frames, options);
        };
      });
      const drops = () => page.evaluate(() => (window as unknown as { drops: Record<string, string> }).drops);
      await signIn(page);
      await expect(openJob(page, "26-900001")).toBeVisible();
      await expect(page.getByTitle(/^Connected/)).toBeVisible();
      expect(await drops()).toEqual({}); // not on the first load

      await db.page(row("26-900003", "STHALL1", { received_at: new Date().toISOString() }));
      await expect(openJob(page, "26-900003")).toBeVisible({ timeout: 5_000 });
      const started = Object.values(await drops());
      if (reducedMotion === "reduce") {
        expect(started).toEqual([]);
        return;
      }
      expect(started).toHaveLength(3); // the new job, and the two it pushes down
      for (const from of started) expect(from).toMatch(/^translateY\(-[\d.]+px\)$/);
      // Everything ends in its place.
      await expect.poll(() => page.locator("tr[data-job]").evaluateAll((rows) =>
        rows.map((el) => getComputedStyle(el).transform))).toEqual(["none", "none", "none"]);
    });
  }

  test("a search with no matches does not leave other jobs on screen", async ({ page }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    await page.getByRole("textbox", { name: /search/i }).fill("zzzz");
    await expect(openJob(page, "26-900001")).toBeHidden();
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(openJob(page, "26-900001")).toBeVisible();
  });
});

test.describe("which jobs are shown", () => {
  /** Areas as lib/push-client.ts remembers them on a device that has chosen some. */
  const chooseAreas = (page: Page, prefs: object) => page.addInitScript((value) => {
    localStorage.setItem("belterhub.alerts.prefs", JSON.stringify(value));
  }, { alertAll: false, lgas: [], stations: [], fireDigest: false, ...prefs });
  const view = (page: Page, name: string) => page.getByRole("group", { name: "View" }).getByRole("button", { name });

  test("everything by default; My areas hides the rest, counts it, and is remembered", async ({ page }) => {
    await chooseAreas(page, { lgas: ["YASS VALLEY"] });
    await signIn(page);
    await expect(openJob(page, "900002")).toBeVisible();
    await view(page, "My areas").click();
    await expect(openJob(page, "900002")).toBeHidden();
    await expect(openJob(page, "26-900001")).toBeVisible();
    await expect(page.getByText("1 more outside your areas in the last hour")).toBeVisible();

    await page.reload();
    await expect(view(page, "My areas")).toHaveAttribute("aria-pressed", "true");
    await expect(openJob(page, "900002")).toBeHidden();
    await page.getByRole("button", { name: "Show all" }).click();
    await expect(openJob(page, "900002")).toBeVisible();
  });

  test("with no areas chosen, My areas says so and still shows every job", async ({ page }) => {
    await signIn(page);
    await view(page, "My areas").click();
    await expect(page.getByText(/no areas chosen/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Choose areas" })).toBeVisible();
    await expect(openJob(page, "26-900001")).toBeVisible();
    await expect(openJob(page, "900002")).toBeVisible();
  });

  test("a filter says it is on, explains an empty board, and clears in one tap", async ({ page }) => {
    await db.sql("update public.incidents set stopped_at = now()");
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    await page.getByRole("button", { name: /^Filter/ }).click();
    await page.getByRole("button", { name: "Hide stood down" }).click();
    await expect(page.getByText("No jobs with these filters. 2 jobs hidden.")).toBeVisible();
    await expect(page.getByText(/Filter on: stood-down jobs hidden/)).toBeVisible();
    await page.getByRole("button", { name: "Clear filter" }).click();
    await expect(openJob(page, "26-900001")).toBeVisible();
  });

  test("a new job is announced once, whichever view is on", async ({ page }) => {
    await signIn(page);
    await expect(page.getByTitle(/^Connected/)).toBeVisible();
    await db.page(row("26-900003", "STHALL1", { received_at: new Date().toISOString() }));
    await expect(page.getByRole("status").filter({ hasText: "New job: GRASS FIRE, 10 NORTH ST, SUTTON" })).toHaveCount(1);
  });
});
