import assert from "node:assert/strict";
import { test } from "node:test";
import { loginWithRetry } from "./sources/pagermon";
import { health } from "./health";

test("an unreachable or refusing PagerMon is retried with backoff, never thrown", async (t) => {
  t.mock.method(console, "error", () => {});
  const answers: Array<() => Response> = [
    () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); },
    () => new Response(null, { status: 401 }),
    () => new Response(null, { headers: { "set-cookie": "connect.sid=abc; Path=/" } }),
  ];
  t.mock.method(globalThis, "fetch", async () => answers.shift()!());
  const waits: number[] = [];
  const errors: (string | null)[] = [];
  await loginWithRetry("http://pagermon.invalid", "u", "p", async (ms) => {
    waits.push(ms);
    errors.push(health.rows().find((r) => r.source === "pagermon")!.last_error);
  });
  assert.deepEqual(waits, [15_000, 30_000]);
  assert.match(errors[0]!, /ENOTFOUND/);
  assert.equal(errors[1], "login refused");
  assert.equal(answers.length, 0);
});
