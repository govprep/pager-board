import { test as base, expect, type Page } from "@playwright/test";
import { fulfilMapbox } from "./mapbox";

const DB_URL = `http://127.0.0.1:${process.env.FAKE_SUPABASE_PORT ?? 54399}`;

/** The one code every seeded database accepts. */
export const CODE = "E2ECODE1";

async function control<T>(action: string, data: unknown = {}): Promise<T> {
  const res = await fetch(`${DB_URL}/__test/${action}`, { method: "POST", body: JSON.stringify(data) });
  if (!res.ok) throw new Error(`fake-supabase ${action}: ${await res.text()}`);
  return await res.json() as T;
}

export type IncidentRow = {
  id: string; incident_no: string; type: string; unit: string; location: string;
  received_at: string; raw: string; coords?: { lng: number; lat: number } | null;
};

export const db = {
  sql: <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => control<T[]>("sql", { sql, params }),
  /** Insert a row and announce it over Realtime, as a page arriving does. */
  page: (record: IncidentRow) => control<IncidentRow>("live", { table: "incidents", record }),
};

/** One row of a job. A job is several of these sharing an incident number. */
export function row(incidentNo: string, unit: string, over: Partial<IncidentRow> = {}): IncidentRow {
  return {
    id: `${incidentNo}-${unit}`,
    incident_no: incidentNo,
    type: "GRASS FIRE",
    unit,
    location: "10 NORTH ST,SUTTON,YASS VALLEY (NSW),2620",
    received_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    raw: `2 ${unit} - ${incidentNo} - Grass fire - FIRECALL - 10 NORTH ST,SUTTON,YASS VALLEY (NSW),2620`,
    ...over,
  };
}

const JOBS: IncidentRow[] = [
  row("26-900001", "STSUTTO1", { coords: { lng: 149.2558, lat: -35.1588 } }),
  row("26-900001", "STGUNDA1", { coords: { lng: 149.2558, lat: -35.1588 } }),
  row("26-900001", "STBYWON7", { coords: { lng: 149.2558, lat: -35.1588 } }),
  row("900002", "428 QUEANBEYAN", {
    type: "AFA", location: "", raw: "FRINC TYPE: AFA TURNOUT: 428 INC: 900002",
    received_at: new Date(Date.now() - 40 * 60_000).toISOString(),
  }),
];

async function seed() {
  await control("reset");
  await db.sql("insert into public.members (label, code, max_devices) values ('E2E Member', $1, 3)", [CODE]);
  await db.sql(
    `insert into public.incidents (id, incident_no, type, unit, location, coords, received_at, raw)
       select id, incident_no, type, unit, location, coords, received_at, raw
         from jsonb_populate_recordset(null::public.incidents, $1::jsonb)`, [JSON.stringify(JOBS)]);
  await db.sql(
    `insert into public.pager_messages (hash, raw, status, incident_no, sources, received_at)
       select encode(sha256(raw::bytea), 'hex'), raw, 'incident', incident_no, '{e2e}', received_at from public.incidents`);
  await db.sql(
    `insert into public.pager_messages (hash, raw, status, sources) values
       (encode(sha256('noise'), 'hex'), 'SES TEST PAGE PLEASE IGNORE', 'dropped', '{e2e}')`);
}

/** Enrol through the form, as a member does. Leaves the page signed in. */
export async function signIn(page: Page, path = "/") {
  await page.goto(path);
  await page.getByRole("textbox", { name: "Access code" }).fill(CODE);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Access code" })).toBeHidden();
}

/** Sign out, through the menu where the header is narrow enough to have one. */
export async function signOut(page: Page) {
  const menu = page.getByRole("button", { name: "Menu" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("textbox", { name: "Access code" })).toBeVisible();
}

export const openJob = (page: Page, incidentNo: string) =>
  page.getByRole("button", { name: `Open incident ${incidentNo}` });

export const test = base.extend<{ database: void; csp: string[]; outside: void }>({
  // The app installs its worker everywhere. Requests that pass through one can
  // slip past the routes below, so only the specs about it let it in.
  serviceWorkers: "block",

  database: [async ({}, use) => { await seed(); await use(); }, { auto: true }],

  // Every test doubles as a CSP check: a policy that is one host short shows up
  // as a console line on whichever screen needed it. A test that means to
  // trip the policy empties the list itself.
  csp: [async ({ context }, use) => {
    const violations: string[] = [];
    context.on("console", (message) => {
      if (/content.security.policy/i.test(message.text())) violations.push(message.text());
    });
    await use(violations);
    expect(violations, "Content-Security-Policy violations").toEqual([]);
  }, { auto: true }],

  // Nothing leaves this machine. Mapbox is answered here; anything else that
  // tries is a dependency nobody meant to add.
  outside: [async ({ context }, use) => {
    const unexpected: string[] = [];
    await context.route((url) => !["localhost", "127.0.0.1"].includes(url.hostname) && url.protocol.startsWith("http"), async (route) => {
      const url = new URL(route.request().url());
      if (await fulfilMapbox(route, url)) return;
      unexpected.push(url.origin);
      await route.abort();
    });
    await use();
    expect(unexpected, "requests to unexpected hosts").toEqual([]);
  }, { auto: true }],
});

export { expect };
