import assert from "node:assert/strict";
import { test } from "node:test";
import { enrol, finishUpgrade, signOutDevice, startSession } from "./access-client";
import { getSessionInfo, setIsAdmin, setSessionInfo } from "./session-client";

const KEY = "belterhub.invite";

/** A browser and server in miniature: one valid token, and a cookie jar. */
function world(t: { after(fn: () => void): void }, o: { stored?: string; cookie?: string; refusesCookies?: boolean } = {}) {
  const w = {
    stored: new Map<string, string>(o.stored ? [[KEY, o.stored]] : []),
    cookie: o.cookie ?? null as string | null,
    valid: new Set(["good"]),
    fail: null as null | "offline" | number,
    failCookieOnly: null as null | "offline" | number,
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
    const fail = w.fail ?? (body.token ? null : w.failCookieOnly);
    if (fail === "offline") throw new TypeError("Failed to fetch");
    if (fail) return new Response("{}", { status: fail });
    if (url === "/api/enroll") { if (!o.refusesCookies) w.cookie = "good"; return Response.json({ ok: true }, { status: 201 }); }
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
const signIn = async () => {
  const r = await startSession();
  if (r.status === "ok") await finishUpgrade(r.storedToken);
  return r.status;
};

test("a legacy device moves to the cookie, and only then loses its stored token", async (t) => {
  const w = world(t, { stored: "good" });
  const r = await startSession();
  assert.equal(r.status, "ok");
  assert.equal(w.stored.get(KEY), "good", "kept until the cookie is proven");
  assert.equal(await finishUpgrade((r as { storedToken: string }).storedToken), true);
  assert.deepEqual(w.calls, ["POST /api/session +token", "POST /api/session"]);
  assert.equal(w.stored.has(KEY), false);
  assert.equal(await signIn(), "ok");
});
test("a browser that refuses cookies carries on with its stored token", async (t) => {
  const w = world(t, { stored: "good", refusesCookies: true });
  for (let i = 0; i < 3; i++) assert.equal(await signIn(), "ok");
  assert.equal(w.stored.get(KEY), "good");
});
test("a failed proof of any kind keeps the stored token", async (t) => {
  const w = world(t, { stored: "good" });
  for (const failure of ["offline", 400, 401, 403, 429, 500, 503] as const) {
    w.failCookieOnly = failure;
    assert.equal(await signIn(), "ok");
    assert.equal(w.stored.get(KEY), "good", String(failure));
  }
  w.failCookieOnly = null;
  assert.equal(await signIn(), "ok");
  assert.equal(w.stored.has(KEY), false);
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
test("two tabs upgrading together both end up signed in", async (t) => {
  const w = world(t, { stored: "good" });
  assert.deepEqual(await Promise.all([signIn(), signIn()]), ["ok", "ok"]);
  assert.equal(w.stored.has(KEY), false);
  assert.equal(await signIn(), "ok");
});
test("a token another tab stored meanwhile isn't deleted", async (t) => {
  const w = world(t, { stored: "good" });
  const r = await startSession();
  w.stored.set(KEY, "newer");
  await finishUpgrade((r as { storedToken: string }).storedToken);
  assert.equal(w.stored.get(KEY), "newer");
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
test("enrolling with cookies blocked doesn't spend a device slot", async (t) => {
  const w = world(t, { refusesCookies: true });
  assert.match((await enrol("CODE"))!, /blocking cookies/);
  assert.deepEqual(w.calls, []);
});
test("sign-out turns alerts off first, and only forgets once the server agrees", async (t) => {
  const w = world(t, { stored: "good", refusesCookies: true });
  const alerts = async () => { w.calls.push("alerts off"); throw new Error("push service down"); };
  w.fail = 503;
  assert.equal(await signOutDevice(alerts), false);
  assert.equal(w.stored.get(KEY), "good");
  w.fail = "offline";
  assert.equal(await signOutDevice(alerts), false);
  w.fail = null;
  w.calls.length = 0;
  assert.equal(await signOutDevice(alerts), true);
  assert.deepEqual(w.calls, ["alerts off", "DELETE /api/session +token"]);
  assert.equal(w.stored.has(KEY), false);
  assert.equal(await signIn(), "none");
});
test("a hung push service doesn't hold up sign-out", async (t) => {
  const w = world(t, { cookie: "good" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const done = signOutDevice(() => new Promise(() => {}));
  t.mock.timers.tick(8000);
  await Promise.resolve();
  assert.deepEqual(w.calls, [], "the session outlives disableAlerts' own 8 s limit");
  t.mock.timers.tick(2000);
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
