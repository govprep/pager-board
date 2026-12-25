import test from "node:test";
import assert from "node:assert/strict";
import { fetchWithTimeout } from "../lib/supabase-server";
import { makeWriter } from "./poster";

const LINE = "CMEASCR1 - 26-000001 - Structure fire - FIRECALL - RINGWOOD RD,KIAMA (NSW),2533";

test("a page the database wouldn't take is written again, with the time it was heard", async (t) => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "key";
  delete process.env.SLACK_BOT_TOKEN;
  for (const m of ["log", "warn", "error"] as const) t.mock.method(console, m, () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const writes: any[] = [];
  let answered = () => {};
  t.mock.method(globalThis, "fetch", async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/incidents") && init.method === "POST") {
      writes.push(JSON.parse(init.body)[0]);
      answered();
      if (writes.length < 3) return Response.json({ message: "database is restarting" }, { status: 400 });
    }
    return Response.json([]);
  });
  const nth = (n: number) => new Promise<void>((r) => { answered = () => { if (writes.length >= n) r(); }; answered(); });
  const settle = () => new Promise((r) => setImmediate(r));

  const { post } = makeWriter({ deliverPushes: false });
  await post([{ raw: LINE }], "test");
  assert.equal(writes.length, 1);
  await new Promise((r) => setImmediate(() => setImmediate(r)));
  for (const [n, wait] of [[2, 2_000], [3, 4_000]] as const) {
    t.mock.timers.tick(wait);
    await nth(n);
    for (let i = 0; i < 20; i++) await settle();
  }
  t.mock.timers.tick(120_000);
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(writes.length, 3, "and once stored, it's left alone");
  assert.equal(new Set(writes.map((w) => w.received_at)).size, 1);
});

test("a database call that never answers is given up on", async (t) => {
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new Error("timed out")));
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => { init.signal!.throwIfAborted(); return new Response(); });
  await assert.rejects(fetchWithTimeout("https://db.test"), /timed out/);
});
