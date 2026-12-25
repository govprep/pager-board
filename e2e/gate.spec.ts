import { CODE, db, expect, openJob, signIn, test } from "./support/fixtures";

test.describe("access gate", () => {
  test("a new device is asked for a code and shown no incidents", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Enter your code" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Access code" })).toBeEditable();
    await expect(page.getByRole("button", { name: "Enter", exact: true })).toBeDisabled();
    await expect(page.getByText("26-900001")).toHaveCount(0);
  });

  test("a wrong code says so and stays on the form", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("textbox", { name: "Access code" }).fill("NOPE");
    await page.getByRole("button", { name: "Enter", exact: true }).click();
    // By text, not just role: Next keeps an empty alert region of its own.
    await expect(page.getByRole("alert").filter({ hasText: "That code isn't valid." })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Access code" })).toBeVisible();
  });

  test("a code already on its maximum number of devices is refused", async ({ page }) => {
    await db.sql("update public.members set max_devices = 0");
    await page.goto("/");
    await page.getByRole("textbox", { name: "Access code" }).fill(CODE);
    await page.getByRole("button", { name: "Enter", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "maximum number of devices" })).toBeVisible();
  });

  test("an invite link enrols, and the code does not stay in the address bar", async ({ page }) => {
    await page.goto(`/?code=${CODE}`);
    await expect(openJob(page, "26-900001")).toBeVisible();
    expect(new URL(page.url()).search).toBe("");
  });

  test("a signed-in device stays signed in across a reload, using one slot", async ({ page }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    await page.reload();
    await expect(openJob(page, "26-900001")).toBeVisible();
    const [{ n }] = await db.sql<{ n: number }>("select count(*)::int as n from public.member_devices");
    expect(n).toBe(1);
  });

  test("a revoked device is locked out on its next visit", async ({ page }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    await db.sql("update public.member_devices set revoked_at = now()");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Access removed" })).toBeVisible();
    await expect(openJob(page, "26-900001")).toHaveCount(0);
  });
});
