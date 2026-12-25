import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { authenticatedFetch, onAccessToken, setAccessToken, setSessionRefresher, SESSION_MS } from "./session-client";

let sent: string[] = [];
let accepts = new Set<string>();
const define = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
define("window", { location: { href: "https://board.example/", origin: "https://board.example" } });
define("fetch", async (_url: string, init: RequestInit) => {
  const token = new Headers(init.headers).get("authorization")!.replace("Bearer ", "");
  sent.push(token);
  return new Response("{}", { status: accepts.has(token) ? 200 : 401 });
});
const settle = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  setAccessToken(null);
  setSessionRefresher(null);
  sent = [];
  accepts = new Set(["new"]);
});

test("a request made on waking waits for the new token instead of using the expired one", async () => {
  setAccessToken("old", Date.now() - 1);
  let asked = 0;
  setSessionRefresher(async () => { asked++; });
  const reply = authenticatedFetch("/api/x");
  await settle();
  assert.deepEqual([sent, asked], [[], 1]);
  setAccessToken("new");
  assert.equal((await reply).status, 200);
  assert.deepEqual(sent, ["new"]);
});

test("a 401 asks for a new session and tries once more", async () => {
  setAccessToken("old");
  setSessionRefresher(async () => { await settle(); setAccessToken("new"); });
  assert.equal((await authenticatedFetch("/api/x", { method: "POST", body: "{}" })).status, 200);
  assert.deepEqual(sent, ["old", "new"]);
  accepts.clear();
  setSessionRefresher(async () => { setAccessToken("newer"); });
  assert.equal((await authenticatedFetch("/api/x")).status, 401);
  assert.equal(sent.length, 4, "once, not for ever");
});

test("a 401 for a token that has since been replaced doesn't ask again", async () => {
  setAccessToken("old");
  let asked = 0;
  setSessionRefresher(async () => { asked++; });
  const reply = authenticatedFetch("/api/x");
  setAccessToken("new");
  assert.equal((await reply).status, 200);
  assert.equal(asked, 0);
});

test("when no new session can be had the 401 stands", async () => {
  setAccessToken("old");
  setSessionRefresher(async () => {});
  assert.equal((await authenticatedFetch("/api/x")).status, 401);
  assert.deepEqual(sent, ["old"]);
});

test("waiting ends: after 15 s, on sign-out, or when the caller gives up", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  setSessionRefresher(() => new Promise(() => {}));
  const expired = () => setAccessToken("old", Date.now() - 1);

  expired();
  const slow = authenticatedFetch("/api/x");
  t.mock.timers.tick(15_000);
  await assert.rejects(slow, /session/i);

  const out = authenticatedFetch("/api/x");
  setAccessToken(null);
  await assert.rejects(out, /session/i);

  expired();
  const caller = new AbortController();
  const given = authenticatedFetch("/api/x", { signal: caller.signal });
  caller.abort(new Error("caller left"));
  await assert.rejects(given, /caller left/);
  assert.deepEqual(sent, []);
});

test("listeners hear new tokens, not repeats or sign-out", () => {
  let heard = 0;
  const stop = onAccessToken(() => { heard++; });
  setAccessToken("a");
  setAccessToken("a", Date.now() + SESSION_MS);
  setAccessToken(null);
  setAccessToken("b");
  stop();
  setAccessToken("c");
  assert.equal(heard, 2);
});
