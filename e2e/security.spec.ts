import { db, expect, signIn, test } from "./support/fixtures";

test.describe("security headers", () => {
  test.use({ serviceWorkers: "allow" });

  test("every kind of response carries them", async ({ request }) => {
    for (const path of ["/", "/map", "/raw", "/sw.js", "/api/incidents"]) {
      const headers = (await request.get(path)).headers();
      expect(headers["content-security-policy"], path).toContain("frame-ancestors 'none'");
      expect(headers["strict-transport-security"], path).toBe("max-age=31536000");
      expect(headers["permissions-policy"], path).toContain("geolocation=()");
      expect(headers["x-content-type-options"], path).toBe("nosniff");
      expect(headers["x-powered-by"], path).toBeUndefined();
    }
    expect((await request.get("/api/incidents")).headers()["cache-control"]).toBe("private, no-store");
  });

  // Also what shows the violation check in support/fixtures.ts can fail.
  test("the policy blocks foreign scripts, eval and unlisted hosts", async ({ page, csp }) => {
    await page.goto("/");
    const blocked = await page.evaluate(async () => {
      const script = new Promise<boolean>((resolve) => {
        const el = document.createElement("script");
        el.src = "https://evil.example/x.js";
        el.onload = () => resolve(false);
        el.onerror = () => resolve(true);
        document.head.append(el);
      });
      const send = fetch("https://evil.example/", { mode: "no-cors" }).then(() => false, () => true);
      const inline = document.createElement("script");
      // In a timer: the browser lets anything run directly by evaluate() use eval,
      // whatever the page's policy says.
      inline.textContent = "window.__eval = new Promise((r) => setTimeout(() => { try { new Function('return 1')(); r('ran'); } catch { r('blocked'); } }))";
      document.head.append(inline);
      const evaluated = await (window as unknown as { __eval: Promise<string> }).__eval;
      return { script: await script, send: await send, eval: evaluated === "blocked" };
    });
    expect(blocked).toEqual({ script: true, send: true, eval: true });
    // The script and the fetch. The eval is caught, so it may not be logged.
    await expect.poll(() => csp.length).toBeGreaterThanOrEqual(2);
    csp.length = 0;
  });

  test("WebAssembly still compiles, which Mapbox needs for some labels", async ({ page }) => {
    await page.goto("/");
    expect(await page.evaluate(async () => {
      const inline = document.createElement("script");
      inline.textContent = "window.__wasm = WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0])).then(() => true, () => false);";
      document.head.append(inline);
      return (window as unknown as { __wasm: Promise<boolean> }).__wasm;
    })).toBe(true);
  });

  test("the service worker installs under the policy", async ({ page }) => {
    await page.goto("/");
    expect(await page.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js");
      return (await navigator.serviceWorker.ready).active?.scriptURL;
    })).toMatch(/\/sw\.js$/);
  });
});

test.describe("API access", () => {
  test("reads need an enrolled device, and wiping needs more than one", async ({ page, request }) => {
    expect((await request.get("/api/incidents")).status()).toBe(401);
    expect((await request.get("/api/raw")).status()).toBe(401);

    const session = page.waitForResponse((res) => res.url().endsWith("/api/session") && res.ok());
    await signIn(page);
    const { accessToken } = await (await session).json() as { accessToken: string };
    const headers = { Authorization: `Bearer ${accessToken}` };
    expect((await request.get("/api/incidents", { headers })).status()).toBe(200);
    expect((await request.delete("/api/incidents", { headers })).status()).toBe(401);
    const [{ n }] = await db.sql<{ n: number }>("select count(*)::int as n from public.incidents");
    expect(n).toBeGreaterThan(0);
  });
});
