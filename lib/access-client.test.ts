import assert from "node:assert/strict";
import { test } from "node:test";
import { enrol, signOutDevice, startSession } from "./access-client";
import { getSessionInfo, setIsAdmin, setSessionInfo } from "./session-client";

const KEY = "belterhub.invite";

/** A browser and server in miniature: one valid token, and a cookie jar. */
function world(t: { after(fn: () => void): void }, o: { stored?: string; cookie?: string; refusesCookies?: boolean } = {}) {
  const w = {
    stored: new Map<string, string>(o.stored ? [[KEY, o.stored]] : []),
    cookie: o.cookie ?? null as string | null,
    valid: new Set(["good"]),
    fail: null as null | "offline" | number,
    enrolStatus: 201,
    hang: false,
    hangBody: false,
    calls: [] as string[],
    storageThrows: false,
  };
  const g = globalThis as any;
  const before = { fetch: g.fetch, localStorage: Object.getOwnPropertyDescriptor(g, "localStorage"), navigator: Object.getOwnPropertyDescriptor(g, "navigator") };
  const guard = () => { if (w.storageThrows) throw new Error("SecurityError"); };
  Object.defineProperty(g, "localStorage", { configurable: true, value: {
    getItem: (k: string) => { guard(); return w.stored.get(k) ?? null; },
    setItem: (k: string, v: string) => { guard(); w.stored.set(k, v); },
    removeItem: (k: string) => { guard(); w.stored.delete(k); },
  } });
  Object.defineProperty(g, "navigator", { configurable: true, value: { userAgent: "ua", cookieEnabled: !o.refusesCookies } });
  g.fetch = async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    w.calls.push(`${init.method} ${url}${body.token ? " +token" : ""}`);
    const { fail } = w;
    const aborted = new Promise<never>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    aborted.catch(() => {});
    if (w.hang) return aborted;
    if (w.hangBody) return { ok: true, status: 200, json: () => aborted } as unknown as Response;
    if (fail === "offline") throw new TypeError("Failed to fetch");
    if (fail) return new Response("{}", { status: fail });
    if (url === "/api/enroll") { if (!o.refusesCookies) w.cookie = "good"; return Response.json({ ok: true, error: "You're in. Reload this page." }, { status: w.enrolStatus }); }
    const presented = [w.cookie, body.token].filter(Boolean);
    if (init.method === "DELETE") { presented.forEach((p) => w.valid.delete(p)); w.cookie = null; return Response.json({ ok: true }); }
    if (!presented.length) return new Response("{}", { status: 401 });
    const ok = presented.find((p) => w.valid.has(p));
    if (!ok) return new Response("{}", { status: 403 });
    if (!o.refusesCookies) w.cookie = ok;
    return Response.json({ accessToken: "jwt", label: "Jane", isAdmin: false });
  };
  t.after(() => {
    g.fetch = before.fetch;
    for (const k of ["localStorage", "navigator"] as const) {
      if (before[k]) Object.defineProperty(g, k, before[k]!); else delete g[k];
    }
  });
  return w;
}
const signIn = async () => (await startSession()).status;

test("a device enrolled before the cookie keeps its stored token, for old tabs and a rollback", async (t) => {
  const w = world(t, { stored: "good" });
  for (let i = 0; i < 3; i++) assert.equal(await signIn(), "ok");
  assert.equal(w.cookie, "good");
  assert.equal(w.stored.get(KEY), "good");
});
test("a browser that refuses cookies carries on with its stored token", async (t) => {
  const w = world(t, { stored: "good", refusesCookies: true });
  for (let i = 0; i < 3; i++) assert.equal(await signIn(), "ok");
  assert.equal(w.stored.get(KEY), "good");
});
test("offline, 5xx and even revoked never delete the stored token", async (t) => {
  const w = world(t, { stored: "good" });
  for (const failure of ["offline", 500, 503, 400] as const) {
    w.fail = failure;
    assert.equal(await signIn(), "unavailable");
  }
  w.fail = null;
  w.valid.clear();
  assert.equal(await signIn(), "revoked");
  assert.equal(w.stored.get(KEY), "good");
  w.valid.add("good"); // access turned back on
  assert.equal(await signIn(), "ok");
});
test("blocked storage still works on the cookie", async (t) => {
  const w = world(t, { cookie: "good" });
  w.storageThrows = true;
  assert.equal(await signIn(), "ok");
});
test("enrolment", async (t) => {
  const w = world(t);
  assert.equal(await signIn(), "none");
  assert.equal(await enrol("CODE"), null);
  assert.equal(await signIn(), "ok");
  w.fail = "offline";
  assert.match((await enrol("CODE"))!, /Network error/);
});
test("a new enrolment forgets the token it replaces, but not when nothing new was made", async (t) => {
  const w = world(t, { stored: "dead" });
  w.enrolStatus = 200; // the server knew this device already
  assert.equal(await enrol("CODE"), null);
  assert.equal(w.stored.get(KEY), "dead");
  w.enrolStatus = 201;
  w.fail = 503;
  assert.notEqual(await enrol("CODE"), null);
  assert.equal(w.stored.get(KEY), "dead");
  w.fail = null;
  assert.equal(await enrol("CODE"), null);
  assert.equal(w.stored.has(KEY), false);
});
test("a request that never answers gives up after 15 s", async (t) => {
  const w = world(t, { cookie: "good" });
  w.hang = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const session = startSession();
  const code = enrol("CODE");
  const out = signOutDevice(async () => { w.calls.push("alerts off"); });
  t.mock.timers.tick(15_000);
  assert.deepEqual(await session, { status: "unavailable" });
  assert.match((await code)!, /try again/);
  assert.equal(await out, false);
  assert.ok(!w.calls.includes("alerts off"));
});
test("a session body that never finishes gives up too", async (t) => {
  const w = world(t, { cookie: "good" });
  w.hangBody = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const session = startSession();
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(15_000);
  assert.deepEqual(await session, { status: "unavailable" });
});
test("enrolling with cookies blocked doesn't spend a device slot", async (t) => {
  const w = world(t, { refusesCookies: true });
  assert.match((await enrol("CODE"))!, /blocking cookies/);
  assert.deepEqual(w.calls, []);
});
test("sign-out touches nothing on this device until the server has agreed", async (t) => {
  const w = world(t, { stored: "good", refusesCookies: true });
  const alerts = async () => { w.calls.push("alerts off"); throw new Error("push service down"); };
  for (const failure of [503, "offline"] as const) {
    w.fail = failure;
    assert.equal(await signOutDevice(alerts), false);
    assert.equal(w.stored.get(KEY), "good");
    assert.ok(!w.calls.includes("alerts off"), "alerts stay on while the device is signed in");
  }
  w.fail = null;
  w.calls.length = 0;
  assert.equal(await signOutDevice(alerts), true);
  assert.deepEqual(w.calls, ["DELETE /api/session +token", "alerts off"]);
  assert.equal(w.stored.has(KEY), false);
  assert.equal(await signIn(), "none");
});
test("a hung push service doesn't hold up sign-out", async (t) => {
  world(t, { cookie: "good" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let hung = false;
  const done = signOutDevice(() => { hung = true; return new Promise(() => {}); });
  while (!hung) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(10_000);
  assert.equal(await done, true);
});
test("session info", () => {
  setSessionInfo({ label: "Jane", isAdmin: true });
  const first = getSessionInfo();
  setSessionInfo({ label: "Jane", isAdmin: true });
  assert.equal(getSessionInfo(), first, "unchanged info keeps its identity");
  setIsAdmin(false);
  assert.deepEqual(getSessionInfo(), { label: "Jane", isAdmin: false });
  setSessionInfo(null);
  assert.deepEqual(getSessionInfo(), { label: "", isAdmin: false });
});
