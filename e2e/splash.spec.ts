import { expect, test } from "./support/fixtures";

const shown = "getComputedStyle(document.querySelector('.splash')).display !== 'none'";

test("the logo's entrance plays once per launch and gets out of the way", async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(shown)).toBe(true);
  await expect(page.locator(".splash")).toBeHidden();
  await page.reload();
  expect(await page.evaluate(shown)).toBe(false);
});

test("a tapped notification goes straight to its job", async ({ page }) => {
  await page.goto("/?incident=26-900001");
  expect(await page.evaluate(shown)).toBe(false);
});
