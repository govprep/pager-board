// What only a rendered page can show: that it fits, and that a thumb can hit it.
import type { Page } from "@playwright/test";
import { db, expect, openJob, row, signIn, test } from "./support/fixtures";

const SIZES = [
  { name: "small phone", width: 320, height: 568 },
  { name: "phone on its side", width: 740, height: 360 },
  { name: "tablet", width: 820, height: 1180 },
];

/** Anything sticking out of the window, and any text under 12px. */
const faults = (page: Page) => page.evaluate(() => {
  const found: string[] = [];
  const width = document.documentElement.clientWidth;
  for (const el of document.querySelectorAll<HTMLElement>("body *")) {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (!box.width || style.visibility === "hidden" || box.width <= 1) continue;
    const name = `${el.tagName.toLowerCase()}.${el.className}`;
    if (box.right > width + 1 || box.left < -1) found.push(`${name} is outside the window`);
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(style.overflowX)) found.push(`${name} scrolls sideways`);
    const ownText = [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
    if (ownText && parseFloat(style.fontSize) < 12) found.push(`${name} is ${style.fontSize}`);
  }
  return found;
});

const smallTargets = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll<HTMLElement>("button, a[href], input")].flatMap((el) => {
    // A field's target is the label around it.
    const box = (el.closest("label") ?? el).getBoundingClientRect();
    if (!box.width || (box.width >= 43.5 && box.height >= 43.5)) return [];
    return [`${el.getAttribute("aria-label") ?? el.textContent}: ${Math.round(box.width)}x${Math.round(box.height)}`];
  }));

for (const { name, width, height } of SIZES) {
  test(`${name}: the board fits, with every control in reach`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    // The widest header, and the longest words a job can carry.
    await db.sql("update public.member_devices set is_admin = true");
    await db.page(row("26-900009", "STVERYLONGUNITNAME1", { type: "STRUCTURE/BUILDING/HOUSE FIRE", received_at: new Date().toISOString() }));
    await page.reload();
    await expect(openJob(page, "26-900009")).toBeVisible();
    for (const control of [
      page.getByRole("link", { name: "Admin" }), page.getByRole("link", { name: "Map", exact: true }),
      page.getByRole("button", { name: "Menu" }), page.getByRole("textbox", { name: /search/i }),
    ]) await expect(control).toBeInViewport({ ratio: 1 });
    expect(await faults(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);

    await page.getByRole("button", { name: "Menu" }).click();
    await expect(page.getByRole("link", { name: "Raw feed" })).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("link", { name: "Raw feed" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Menu" })).toBeFocused();

    await page.getByRole("button", { name: /^Filter/ }).click();
    expect(await faults(page)).toEqual([]);
  });
}

test("a card leads with type, then place, time and units", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  const card = page.getByRole("row").filter({ has: openJob(page, "26-900001") });
  const tops = [];
  for (const text of ["GRASS FIRE", "10 NORTH ST", /^\d\d:\d\d$/, "STSUTTO1"]) {
    tops.push((await card.getByText(text, { exact: true }).first().boundingBox())!.y);
  }
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
});

test("the raw feed fits a small phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await signIn(page, "/raw");
  await expect(page.getByText("SES TEST PAGE PLEASE IGNORE")).toBeVisible();
  expect(await faults(page)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
});
