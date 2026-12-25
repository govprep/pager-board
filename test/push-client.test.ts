// lib/push-client.ts against a fake browser: what happens to a phone whose
// subscription vanishes, changes key, or is turned off on purpose.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const VAPID = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]);
process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = VAPID.toString("base64url");

const store = new Map<string, string>();
let permission = "granted";
let current: any = null;
let made = 0;
let prompts = 0;
let calls: { path: string; method: string; body: any }[] = [];
let respond: (path: string, method: string, body: any) => { status: number; body?: any };
const swListeners = new Set<(e: any) => void>();

function subscription(endpoint: string, key: Buffer = VAPID) {
  const sub = {
    endpoint, options: { applicationServerKey: new Uint8Array(key).buffer },
    toJSON: () => ({ endpoint, keys: {} }),
    unsubscribe: async () => { if (current === sub) current = null; return true; },
  };
  return sub;
}
const registration = {
  pushManager: {
    getSubscription: async () => current,
    subscribe: async () => (current = subscription(`https://push/${++made}`)),
  },
};
const define = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
define("window", { location: { href: "https://board.example/", origin: "https://board.example" }, PushManager: {}, Notification: {} });
define("navigator", { serviceWorker: {
  register: async () => registration, getRegistration: async () => registration, ready: Promise.resolve(registration),
  addEventListener: (_: string, fn: any) => swListeners.add(fn), removeEventListener: (_: string, fn: any) => swListeners.delete(fn),
} });
define("Notification", { get permission() { return permission; }, requestPermission: async () => { prompts++; return permission; } });
define("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
define("fetch", async (path: string, init: any = {}) => {
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ path, method: init.method ?? "GET", body });
  const r = respond(path, init.method ?? "GET", body);
  return new Response(JSON.stringify(r.body ?? { ok: true }), { status: r.status });
});

// Fresh module state (throttles) for each test.
const require = createRequire(import.meta.url);
let client: typeof import("../lib/push-client");
beforeEach(async () => {
  store.clear(); permission = "granted"; current = null; made = 0; prompts = 0; calls = []; swListeners.clear();
  respond = () => ({ status: 201 });
  delete require.cache[require.resolve("../lib/push-client.ts")];
  client = require("../lib/push-client.ts");
  (await import("../lib/session-client")).setAccessToken("jwt");
});
const posts = () => calls.filter((c) => c.method === "POST" && c.path === "/api/push/subscribe");

test("a lost subscription is replaced silently", async () => {
  store.set("belterhub.alerts.intent", "on");
  assert.equal(await client.repairAlerts(), "on");
  assert.equal(current.endpoint, "https://push/1");
  assert.equal(posts().length, 1);
  assert.equal(prompts, 0);
});

test("a device from before intent was recorded is repaired too", async () => {
  assert.equal(await client.repairAlerts(), "on");
  assert.equal(store.get("belterhub.alerts.intent"), "on");
});

test("nothing happens without permission, and it never asks", async () => {
  permission = "default";
  assert.equal(await client.repairAlerts(), "off");
  permission = "denied";
  assert.equal(await client.repairAlerts(), "blocked");
  assert.deepEqual([calls.length, prompts, current], [0, 0, null]);
});

test("a healthy device isn't re-saved on every return to the foreground", async () => {
  await client.repairAlerts();
  for (let i = 0; i < 5; i++) assert.equal(await client.repairAlerts(), "on");
  assert.equal(posts().length, 1);
});

test("a failed repair reports broken and doesn't hammer the server", async () => {
  respond = () => ({ status: 500 });
  assert.equal(await client.repairAlerts(), "broken");
  assert.equal(await client.repairAlerts(), "broken");
  assert.equal(posts().length, 1);
  respond = () => ({ status: 201 });
  assert.equal(await client.repairAlerts({ force: true }), "on");
});

test("a phone that's briefly offline still counts as on", async () => {
  await client.repairAlerts();
  respond = () => { throw new TypeError("offline"); };
  assert.equal(await client.repairAlerts({ force: true }), "on");
});

test("a subscription made with another VAPID key is rotated", async () => {
  current = subscription("https://push/old", Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 9)]));
  assert.equal(await client.repairAlerts(), "on");
  assert.equal(current.endpoint, "https://push/1");
  assert.equal(posts()[0].body.endpoint, "https://push/1");
});

test("an endpoint the server pruned as dead is replaced, taking the saved settings along", async () => {
  const prefs = { alertAll: false, lgas: ["KIAMA"], stations: [], fireDigest: true, quietStart: 1320, quietEnd: 360 };
  current = subscription("https://push/dead");
  store.set("belterhub.alerts.endpoint", "https://push/dead");
  store.set("belterhub.alerts.prefs", JSON.stringify(prefs));
  respond = (_p, _m, body) => ({ status: body.known ? 410 : 201 });
  assert.equal(await client.repairAlerts(), "on");
  assert.deepEqual(posts().map((c) => [c.body.endpoint, c.body.known]), [["https://push/dead", true], ["https://push/1", false]]);
  assert.deepEqual(posts()[1].body.prefs, prefs);
});

test("an endpoint held by another enrolment is rotated once, not looped", async () => {
  current = subscription("https://push/theirs");
  respond = () => ({ status: 409 });
  assert.equal(await client.repairAlerts(), "broken");
  assert.equal(posts().length, 2);
});

test("turning alerts off sticks through every later open", async () => {
  await client.ensureSubscribed();
  await client.turnOffAlerts();
  assert.equal(current, null);
  assert.equal(calls.at(-1)!.method, "DELETE");
  calls = [];
  assert.equal(await client.repairAlerts({ force: true }), "off");
  assert.deepEqual([calls.length, current], [0, null]);
  // …until its owner turns them back on.
  assert.ok(await client.ensureSubscribed());
  assert.equal(await client.repairAlerts(), "on");
});

test("an off tapped during a repair wins", async () => {
  const repair = client.repairAlerts();
  await client.turnOffAlerts();
  await repair;
  assert.equal(current, null);
  assert.equal(await client.repairAlerts({ force: true }), "off");
});

test("turning off says so when neither end could be reached", async () => {
  await client.ensureSubscribed();
  current.unsubscribe = async () => { throw new Error("nope"); };
  respond = () => ({ status: 500 });
  await assert.rejects(client.turnOffAlerts(), /Couldn't turn alerts off/);
  assert.equal(store.get("belterhub.alerts.intent"), "on");
});

test("disableAlerts never throws, clears settings, and stops self-repair", async () => {
  await client.ensureSubscribed();
  store.set("belterhub.alerts.prefs", "{}");
  current.unsubscribe = async () => { throw new Error("nope"); };
  respond = () => { throw new TypeError("offline"); };
  await client.disableAlerts();
  assert.equal(store.has("belterhub.alerts.prefs"), false);
  assert.equal(store.get("belterhub.alerts.intent"), "off");
  (await import("../lib/session-client")).setAccessToken(null);
  await client.disableAlerts();
});

const fast = { pollMs: 1, waitMs: 40, graceMs: 5 };
const testing = (row: any, lastError: string | null = null) => {
  respond = (path) => path === "/api/push/test"
    ? { status: 201, body: { id: 7, tag: "test:x" } }
    : { status: 200, body: { lastSuccessAt: null, lastFailureAt: null, lastError, recent: [{ id: 7, ...row }] } };
};

test("test alert: shown, accepted, failed and waiting are told apart", async () => {
  testing({ status: "sent" });
  const seen = client.sendTestAlert(fast);
  setTimeout(() => swListeners.forEach((fn) => fn({ data: { type: "push-shown", tag: "test:x" } })), 0);
  assert.deepEqual(await seen, { outcome: "shown" });
  assert.deepEqual(await client.sendTestAlert(fast), { outcome: "accepted" });
  testing({ status: "failed" }, "403");
  assert.deepEqual(await client.sendTestAlert(fast), { outcome: "failed", error: "403" });
  // An expired registration takes its subscription row, and that row's error, with it.
  testing({ status: "failed", lastError: "410" });
  assert.deepEqual(await client.sendTestAlert(fast), { outcome: "failed", error: "410" });
  testing({ status: "pending" });
  assert.deepEqual(await client.sendTestAlert(fast), { outcome: "waiting" });
  assert.equal(swListeners.size, 0);
});

test("test alert: a refusal surfaces the server's reason", async () => {
  respond = () => ({ status: 429, body: { error: "That's a lot of tests." } });
  await assert.rejects(client.sendTestAlert(fast), /lot of tests/);
});

test("stored errors are explained without codes", () => {
  for (const e of ["410", "HTTP 403", "429", "503 upstream", "socket hang up", "ETIMEDOUT", null, "???"]) {
    assert.doesNotMatch(client.plainProblem(e), /\d/);
  }
  assert.match(client.plainProblem("410 Gone"), /expired/);
  assert.match(client.plainProblem("ETIMEDOUT"), /couldn't be reached/);
});
