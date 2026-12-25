// Features specified in docs/superpowers/specs/2026-12-25-overhaul-design.md and
// still being built on other branches. Each is `fixme` until its branch is
// merged: change `test(` to `test(` then, and fix whichever side is wrong.

import type { Page } from "@playwright/test";
import { db, expect, openJob, row, signIn, test } from "./support/fixtures";

/** An hour-old job behind enough newer ones that the first page can't hold it. */
async function buryJob(incidentNo: string, units: string[]) {
  const old = units.map((unit) => row(incidentNo, unit, { received_at: new Date(Date.now() - 60 * 60_000).toISOString() }));
  const newer = Array.from({ length: 210 }, (_, i) =>
    row(`26-8${String(i).padStart(5, "0")}`, "STHALL1", { received_at: new Date(Date.now() - 60_000 - i * 1_000).toISOString() }));
  await db.sql(
    `insert into public.incidents (id, incident_no, type, unit, location, received_at, raw)
       select id, incident_no, type, unit, location, received_at, raw
         from jsonb_populate_recordset(null::public.incidents, $1::jsonb)`, [JSON.stringify([...old, ...newer])]);
}

/** A resource's badge. One the search matched says so in its text as well. */
const badge = (page: Page, unit: string) => page.getByText(new RegExp(`^${unit}( \\(matches search\\))?$`));

const accessTokenFrom = async (page: Page) => {
  const session = page.waitForResponse((res) => res.url().endsWith("/api/session") && res.request().method() === "POST" && res.ok());
  await signIn(page);
  return (await (await session).json() as { accessToken: string }).accessToken;
};

test.describe("contract: board search (board)", () => {
  test("searching one unit keeps the job's other units on screen", async ({ page }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    await page.getByRole("textbox", { name: /search/i }).fill("STGUNDA1");
    await expect(openJob(page, "900002")).toBeHidden();
    for (const unit of ["STSUTTO1", "STGUNDA1", "STBYWON7"]) {
      await expect(badge(page, unit)).toBeVisible();
    }
  });

  test("a job only the server can find comes back whole too", async ({ page }) => {
    await buryJob("26-700001", ["CCOLD1", "CCOLD2"]);
    await signIn(page);
    await page.getByRole("textbox", { name: /search/i }).fill("CCOLD2");
    await expect(openJob(page, "26-700001")).toBeVisible();
    await expect(badge(page, "CCOLD1")).toBeVisible();
    await expect(badge(page, "CCOLD2")).toBeVisible();
  });

  test("a notification link opens a job that isn't on the loaded page", async ({ page }) => {
    await buryJob("26-700001", ["CCOLD1", "CCOLD2"]);
    await signIn(page);
    await page.goto("/?incident=26-700001");
    const card = page.getByRole("dialog", { name: "Incident 26-700001" });
    await expect(card).toBeVisible();
    await expect(card.getByText("CCOLD2", { exact: true })).toBeVisible();
  });
});

test.describe("contract: session (access)", () => {
  test("the device token is in an HttpOnly cookie and nowhere a script can read", async ({ page, context }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    const cookie = (await context.cookies()).find(({ name }) => name === "bh_device");
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/" });
    expect(await page.evaluate(() => localStorage.getItem("belterhub.invite"))).toBeNull();
  });

  test("signing out revokes the device, frees its slot and survives a reload", async ({ page, context }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    await page.getByRole("button", { name: /sign out/i }).click();
    await page.getByRole("alertdialog", { name: /sign out/i }).getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Access code" })).toBeVisible();
    expect((await context.cookies()).some(({ name }) => name === "bh_device")).toBe(false);
    const [{ n }] = await db.sql<{ n: number }>("select count(*)::int as n from public.member_devices where revoked_at is null");
    expect(n).toBe(0);
    await page.reload();
    await expect(page.getByRole("textbox", { name: "Access code" })).toBeVisible();
  });
});

test.describe("contract: admin (access)", () => {
  test("/admin and its API are refused to a member who isn't an admin", async ({ page, request }) => {
    const accessToken = await accessTokenFrom(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    await expect(page.getByRole("link", { name: /admin/i })).toHaveCount(0);

    const res = await request.get("/api/admin/members", { headers: { Authorization: `Bearer ${accessToken}` } });
    expect(res.status()).toBe(403);

    await page.goto("/admin");
    // Let the session settle: "nothing yet" would pass on a loading screen.
    await page.waitForLoadState("networkidle");
    await expect(page.getByText("E2E Member")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /add (a )?(member|person)/i })).toHaveCount(0);
  });

  test("the database flag opens /admin, and its API leaks no token", async ({ page, request }) => {
    const accessToken = await accessTokenFrom(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    await db.sql("update public.member_devices set is_admin = true");
    await page.goto("/admin");
    await expect(page.getByText("E2E Member").first()).toBeVisible();

    const res = await request.get("/api/admin/members", { headers: { Authorization: `Bearer ${accessToken}` } });
    expect(res.status()).toBe(200);
    expect(await res.text()).not.toMatch(/token_?hash|device_?token/i);
  });
});

test.describe("contract: test alert (client)", () => {
  // Headless Chromium has no push service, so the subscription is made up. The
  // keys only have to be the right shape; nothing is ever sent to them.
  test.beforeEach(async ({ context }) => {
    await context.addInitScript(() => {
      const bytes = (length: number, first: number) =>
        btoa(String.fromCharCode(first, ...new Array<number>(length - 1).fill(7))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const endpoint = "https://fcm.googleapis.com/fcm/send/e2e";
      const subscription = {
        endpoint, expirationTime: null, options: {}, unsubscribe: async () => true, getKey: () => null,
        toJSON: () => ({ endpoint, keys: { p256dh: bytes(65, 4), auth: bytes(16, 1) } }),
      };
      Object.defineProperty(Notification, "permission", { get: () => "granted" });
      PushManager.prototype.getSubscription = async () => subscription as unknown as PushSubscription;
      PushManager.prototype.subscribe = async () => subscription as unknown as PushSubscription;
      // The app looks for an existing registration before it asks for a subscription.
      void navigator.serviceWorker.register("/sw.js");
    });
  });

  test("the test alert button queues one test delivery for this device", async ({ page }) => {
    await signIn(page);
    await expect(openJob(page, "26-900001")).toBeVisible();
    const alerts = page.getByRole("button", { name: /alerts/i }).first();
    const send = page.getByRole("button", { name: /test (alert|notification)/i });
    // The panel may open by itself for a device that never chose its areas.
    await expect(alerts.or(send).first()).toBeVisible();
    if (!await send.isVisible()) await alerts.click();
    await send.click();
    await expect.poll(() => db.sql("select kind, status from public.push_deliveries")).toEqual([{ kind: "test", status: "pending" }]);
  });
});
