import { expect, signIn, test } from "./support/fixtures";

test("the raw feed shows lines the board filters out", async ({ page }) => {
  await signIn(page, "/raw");
  await expect(page.getByText("SES TEST PAGE PLEASE IGNORE")).toBeVisible();
  await expect(page.getByText(/2 STSUTTO1 - 26-900001/)).toBeVisible();
});

test("the live map loads its style, tiles and workers", async ({ page }) => {
  // The tile only gets asked for once the style is parsed and a worker is up.
  const tile = page.waitForResponse((res) => /mapbox\.e2e\/\d+\/\d+\/\d+/.test(res.url()));
  // The AFA job carries no address, so placing it takes a geocode.
  const geocode = page.waitForResponse((res) => res.url().includes("/search/geocode/"));
  await signIn(page, "/map");
  await expect(page.getByLabel("Map of recent incidents")).toBeVisible();
  await tile;
  await geocode;
  await expect(page.getByText("The map is unavailable.")).toHaveCount(0);
});

test("the incident card draws its map", async ({ page }) => {
  await signIn(page);
  const tile = page.waitForResponse((res) => /mapbox\.e2e\/\d+\/\d+\/\d+/.test(res.url()));
  await page.getByRole("button", { name: "Open incident 26-900001" }).click();
  await expect(page.getByLabel("Incident location map")).toBeVisible();
  await tile;
  await expect(page.getByText(/Map preview is unavailable/)).toHaveCount(0);
});
