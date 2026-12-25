import type { Page } from "@playwright/test";
import { expect, signIn, test } from "./support/fixtures";

// The console asks its own API for everything; here that is answered with this.
const now = () => new Date().toISOString();
const feed = (data: unknown) => ({ status: "live", updatedAt: now(), source: "e2e", url: "", data });
const incident = (id: number, councilArea: string, level: string) => ({
  id: String(id), title: `TEST FIRE ${id} RD, SOMEWHERE LONG ENOUGH TO WRAP`, detail: "Being controlled", category: "Bush Fire", level,
  location: "SOMEWHERE", councilArea, sizeHa: 12, updatedAt: now(), lat: -34.2, lon: 150.6,
});
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==", "base64");

async function fakeFeeds(page: Page) {
  await page.route("**/api/console/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/console/", "");
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    if (path === "radar/xweather") return route.fulfill({ status: 503, json: {} });
    if (path === "radar/frame") return route.fulfill({ body: PIXEL, contentType: "image/png" });
    if (path === "radar") return route.fulfill({ json: { frames: [{ stamp: "202610280410", observedAt: now() }] } });
    if (path === "lightning") return route.fulfill({ json: { checkedAt: now(), flashes: [{ id: "a", lat: -34.1, lon: 150.7, observedAt: now() }] } });
    if (path === "wind") return route.fulfill({ json: { sites: [{ id: "1", name: "Camden", mapLabel: "Camden", lat: -34.04, lon: 150.69, observedAt: now(), speedKmh: 23, gustKmh: 39, fromDegrees: 270 }] } });
    return route.fulfill({ json: {
      generatedAt: now(),
      station: { lat: -34.1693, lon: 150.6115, observationName: "Camden Airport AWS", radarName: "Wollongong (Appin)" },
      observation: feed({ temperature: 31, apparent: 30, humidity: 25, windKmh: 20, windDirection: "W", gustKmh: 35, rainSince9am: 0, pressure: 1010, history: [] }),
      weatherForecast: feed([]),
      fireDanger: { ...feed(null), status: "unavailable" },
      fireObservations: feed([{ station: "Camden", fbi: 14, rating: "Moderate", observedAt: now() }]),
      rfsIncidents: feed([incident(1, "Wollondilly", "Watch and Act"), incident(2, "Wollondilly", "Advice"), incident(3, "Wingecarribee", "Advice")]),
      rfsFireDanger: feed([{ name: "Illawarra/Shoalhaven", councils: ["Wollondilly", "Wingecarribee"], today: "Extreme", tomorrow: "High", banToday: true, banTomorrow: false }]),
    } });
  });
}
const tab = (page: Page, name: string) => page.getByRole("navigation", { name: "Console screens" }).getByRole("button", { name, exact: true });

test("the board is still where you land, with a way to the console and back", async ({ page }) => {
  await fakeFeeds(page);
  await signIn(page);
  await expect(page.getByRole("button", { name: "Open incident 26-900001" })).toBeVisible();
  const link = page.getByRole("link", { name: "Console" });
  if (!await link.isVisible()) await page.getByRole("button", { name: "Menu" }).click();
  await link.click();
  await expect(page).toHaveURL(/\/console/);
  await expect(page.getByRole("heading", { level: 1, name: "Greater Sydney" })).toBeVisible();
  await page.getByRole("link", { name: /Board/ }).click();
  await expect(page.getByRole("button", { name: "Open incident 26-900001" })).toBeVisible();
});

test("each screen shows its feeds, and the address remembers where it was", async ({ page }) => {
  await fakeFeeds(page);
  await signIn(page, "/console?auto=0");
  await page.getByRole("button", { name: "Next districts" }).click();
  await page.getByRole("button", { name: /^Southern Highlands/ }).click();
  await expect(page.getByText("Total fire ban today")).toBeVisible();
  await expect(page.getByRole("heading", { name: /TEST FIRE/ })).toHaveCount(3);

  await tab(page, "Weather").click();
  await expect(page.getByRole("img", { name: /^Camden: wind 23 km\/h, gust 39 km\/h/ })).toBeVisible();
  await expect(page.getByRole("img", { name: /^Rain radar/ })).toBeVisible();
  await expect(page.getByText(/BoM Wollongong/)).toBeVisible();

  await tab(page, "Fire weather").click();
  await expect(page.getByText("Fire weather outlook unavailable")).toBeVisible();
  await page.reload();
  await expect(tab(page, "Fire weather")).toHaveAttribute("aria-pressed", "true");
});

test("the page of districts you choose is the one it comes back to", async ({ page }) => {
  await fakeFeeds(page);
  await signIn(page, "/console?auto=0");
  const second = page.getByRole("button", { name: /^Southern Highlands/ });
  await page.getByRole("button", { name: "Next districts" }).click();
  await expect(second).toBeVisible();
  await tab(page, "Weather").click();
  await tab(page, "Area").click();
  await expect(second).toBeVisible();
  await page.goto("/console");
  await expect(second).toBeVisible();
  await page.getByRole("button", { name: "Show all pages" }).click();
  await expect(second).toBeHidden();
});

for (const { width, height } of [{ width: 320, height: 568 }, { width: 1920, height: 1080 }]) {
  test(`the console fits ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await fakeFeeds(page);
    await signIn(page, "/console?auto=0&screen=district&district=southern-highlands");
    for (const name of ["District", "Area", "Fire weather", "Weather"]) {
      await tab(page, name).click();
      const main = page.locator(".console-main");
      await expect(main).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${name}: page width`).toBe(true);
      expect(await main.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${name}: screen width`).toBe(true);
      // A wall has nobody to scroll it.
      if (width > 1000) expect(await main.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), `${name}: height`).toBe(true);
    }
  });
}
