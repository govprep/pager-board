import type { Page } from "@playwright/test";
import { expect, openJob, signIn, signOut, test } from "./support/fixtures";

test.use({ serviceWorkers: "allow" });

/** Wait until the worker has the page and everything it needs. */
async function shellKept(page: Page) {
  await expect.poll(() => page.evaluate(async () => {
    const names = (await caches.keys()).filter((name) => name.startsWith("belterhub-offline-"));
    return names.length === 1 && !!(await (await caches.open(names[0])).match("/"));
  })).toBe(true);
}

test("with no connection the app opens on the last board, marked with its age", async ({ page, context }) => {
  await signIn(page);
  await expect(openJob(page, "26-900001")).toBeVisible();
  await shellKept(page);
  await context.setOffline(true);
  await expect(page.getByText(/^Offline, last updated \d\d:\d\d$/)).toBeVisible();

  await page.reload();
  await expect(page.getByText(/^Offline, last updated \d\d:\d\d$/)).toBeVisible();
  await expect(page.getByText("26-900001")).toBeVisible();
  await expect(page.getByText("STGUNDA1", { exact: true })).toBeVisible();

  await context.setOffline(false);
  await expect(openJob(page, "26-900001")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/^Offline/)).toHaveCount(0);
});

test("a signed-out device has no board to show offline", async ({ page, context }) => {
  await signIn(page);
  await expect(openJob(page, "26-900001")).toBeVisible();
  await shellKept(page);
  await signOut(page);
  expect(await page.evaluate(() => localStorage.getItem("belterhub.board.last"))).toBeNull();
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText("Connecting to BelterHub")).toBeVisible();
  await expect(page.getByText(/Unable to connect/)).toBeVisible();
  await expect(page.getByText("26-900001")).toHaveCount(0);
});

test("no incident reaches the worker's cache", async ({ page }) => {
  await signIn(page);
  await expect(openJob(page, "26-900001")).toBeVisible();
  await shellKept(page);
  const kept = await page.evaluate(async () => {
    const out: { url: string; text: string }[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) out.push({ url: new URL(request.url).pathname, text: await (await cache.match(request))!.text() });
    }
    return out;
  });
  expect(kept.filter(({ url, text }) => url.startsWith("/api") || text.includes("26-900001")).map(({ url }) => url)).toEqual([]);
});
