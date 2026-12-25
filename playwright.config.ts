// These tests build Next and run Chromium: about 2 GB. Run them in CI or on a
// workstation, never on the host that runs the feeder.
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 3199);
const DB_PORT = Number(process.env.FAKE_SUPABASE_PORT ?? 54399);
const DB_URL = `http://127.0.0.1:${DB_PORT}`;

// Everything the web app reads, set outright. Next lets a real environment
// variable win over .env files, so a developer's .env.local can't leak into this
// build and point a test at production. All of these are made up.
const env = {
  NEXT_PUBLIC_SUPABASE_URL: DB_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "e2e-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "e2e-service-role-key",
  SUPABASE_JWT_SECRET: "e2e-only-jwt-secret-of-at-least-32-characters",
  INGEST_API_KEY: "e2e-ingest-key",
  NEXT_PUBLIC_MAPBOX_TOKEN: "pk.e2e",
  MAPBOX_TOKEN: "",
  // A valid P-256 public key whose private half was thrown away.
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: "BB4hCDJjEfBYf3R73zUrT49LxW4REXVZB8tHdYPK2tN0pH16V242XKdVftCcQZDoxHCQKyoycvcgc1tmvYqacts",
  VAPID_PUBLIC_KEY: "",
  VAPID_PRIVATE_KEY: "",
  BOARD_URL: `http://localhost:${PORT}`,
  // Test the full policy enforced, whatever production currently does with it.
  CSP_ENFORCE: "1",
  NEXT_TELEMETRY_DISABLED: "1",
};

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results",
  // The tests share one database and reset it between them.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never" }]] : "list",
  use: {
    // localhost, not 127.0.0.1: it is the host the Secure cookie rule exempts.
    baseURL: `http://localhost:${PORT}`,
    timezoneId: "Australia/Sydney",
    locale: "en-AU",
    trace: "retain-on-failure",
    // Mapbox needs WebGL, and CI machines have no GPU.
    launchOptions: { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] },
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: [
    {
      command: "node --import tsx e2e/support/fake-supabase.ts",
      url: `${DB_URL}/ready`,
      env: { FAKE_SUPABASE_PORT: String(DB_PORT) },
      stdout: "pipe",
    },
    {
      // The production build, because that is what the CSP and the bundling
      // apply to. E2E_SKIP_BUILD reuses .next when only the specs changed.
      command: `${process.env.E2E_SKIP_BUILD ? "" : "npx next build && "}npx next start -H localhost -p ${PORT}`,
      url: `http://localhost:${PORT}/manifest.webmanifest`,
      env,
      timeout: 600_000,
      stdout: "pipe",
    },
  ],
});
