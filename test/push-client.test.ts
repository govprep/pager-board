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
type Reply = { status: number; body?: any };
let respond: (path: string, method: string, body: any) => Reply | Promise<Reply>;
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
  const r = await respond(path, init.method ?? "GET", body);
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

/** Holds every save open until released, as a slow connection would. */
function holdSaves() {
  let release!: () => void;
  let saving!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const started = new Promise<void>((r) => { saving = r; });
  // What the server ends up holding, in the order requests are answered.
  const server = { endpoint: null as string | null };
  respond = async (_path, method, body) => {
    if (method === "DELETE") { server.endpoint = null; return { status: 200 }; }
    saving();
    await held;
    server.endpoint = body.endpoint;
    return { status: 201 };
  };
  return { started, release, server };
}

test("an off tapped while a repair is saving wins, at both ends", async () => {
  const { started, release, server } = holdSaves();
  const repair = client.repairAlerts();
  await started;
  const off = client.turnOffAlerts();
  release();
  assert.equal(await repair, "off");
  await off;
  assert.deepEqual([current, server.endpoint, store.get("belterhub.alerts.intent")], [null, null, "off"]);
  assert.equal(await client.repairAlerts({ force: true }), "off");
});

test("signing out while a repair is saving isn't undone by it", async () => {
  const { started, release } = holdSaves();
  const repair = client.repairAlerts();
  await started;
  const done = client.disableAlerts();
  release();
  await Promise.all([repair, done]);
  assert.deepEqual([current, store.get("belterhub.alerts.intent")], [null, "off"]);
});

test("a save answered during sign-out doesn't leave the last owner's areas behind", async () => {
  let release!: () => void;
  let saving!: () => void;
  const started = new Promise<void>((r) => { saving = r; });
  const held = new Promise<void>((r) => { release = r; });
  respond = async (_path, method) => {
    if (method !== "POST") return { status: 200 };
    saving();
    await held;
    return { status: 201, body: { prefs: areas("KIAMA"), chosen: true } };
  };
  const repair = client.repairAlerts();
  await started;
  const done = client.disableAlerts();
  release();
  await Promise.all([repair, done]);
  assert.equal(storedPrefs(), null);
});

test("a turn-off that gives up waiting doesn't happen later behind the owner's back", async (t) => {
  await client.ensureSubscribed();
  const { started, release, server } = holdSaves();
  const repair = client.repairAlerts({ force: true });
  await started;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const off = client.turnOffAlerts();
  t.mock.timers.tick(20_000);
  await assert.rejects(off, /Couldn't turn alerts off/);
  t.mock.timers.reset();
  release();
  assert.equal(await repair, "on");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(current?.endpoint, "https://push/1");
  assert.equal(server.endpoint, "https://push/1");
  assert.equal(await client.repairAlerts({ force: true }), "on");
});

test("a 401 is never reported as on, and the next session is tried at once", async () => {
  await client.repairAlerts();
  respond = () => ({ status: 401, body: { error: "Unauthorized" } });
  assert.equal(await client.repairAlerts({ force: true }), "broken");
  respond = (_p, _m, body) => ({ status: body.known ? 410 : 201 }); // pruned meanwhile
  (await import("../lib/session-client")).setAccessToken("fresh");
  assert.equal(await client.repairAlerts(), "on");
  assert.equal(current.endpoint, "https://push/2");
});

test("checks made while a repair is running share its answer", async () => {
  const { started, release } = holdSaves();
  const first = client.repairAlerts();
  await started;
  const second = client.repairAlerts();
  release();
  assert.deepEqual(await Promise.all([first, second]), ["on", "on"]);
  assert.equal(posts().length, 1);
});

const areas = (lga: string) => ({ alertAll: false, lgas: [lga], stations: [], fireDigest: false, quietStart: null, quietEnd: null });
const storedPrefs = () => JSON.parse(store.get("belterhub.alerts.prefs") ?? "null");

test("a save brings back the areas the server holds, but only chosen ones", async () => {
  respond = () => ({ status: 201, body: { prefs: { ...areas("KIAMA"), alertAll: true }, chosen: false } });
  await client.repairAlerts();
  assert.equal(storedPrefs(), null);
  respond = () => ({ status: 201, body: { prefs: areas("KIAMA"), chosen: true } });
  await client.repairAlerts({ force: true });
  assert.deepEqual(storedPrefs(), areas("KIAMA"));
  // …so an endpoint that dies later is replaced with them.
  respond = (_p, _m, body) => ({ status: body.known ? 410 : 201 });
  await client.repairAlerts({ force: true });
  assert.deepEqual(posts().at(-1)!.body.prefs, areas("KIAMA"));
});

test("areas saved while a repair was in flight aren't overwritten by its older answer", async () => {
  await client.repairAlerts();
  let release!: () => void;
  let saving!: () => void;
  const started = new Promise<void>((r) => { saving = r; });
  const held = new Promise<void>((r) => { release = r; });
  respond = async (_path, method) => {
    if (method === "PUT") return { status: 200 };
    saving();
    await held;
    return { status: 201, body: { prefs: areas("OLD"), chosen: true } };
  };
  const repair = client.repairAlerts({ force: true });
  await started;
  store.set("belterhub.alerts.prefs", JSON.stringify(areas("NEW"))); // another tab's save
  release();
  await repair;
  assert.deepEqual(storedPrefs(), areas("NEW"));
});

test("following tells the rest of the page that alerts came on, and knows when they were off on purpose", async () => {
  assert.equal(client.alertsTurnedOff(), false);
  await client.ensureSubscribed();
  await client.turnOffAlerts();
  assert.equal(client.alertsTurnedOff(), true);
  let told = 0;
  const stop = client.onAlertsChanged(() => { told++; });
  assert.equal(await client.followIncident("26-1"), true);
  stop();
  assert.deepEqual([told, client.alertsTurnedOff()], [1, false]);
});

test("turning off says so when neither end could be reached", async () => {
  await client.ensureSubscribed();
  current.unsubscribe = async () => { throw new Error("nope"); };
  respond = () => ({ status: 500 });
  await assert.rejects(client.turnOffAlerts(), /Couldn't turn alerts off/);
  assert.equal(store.get("belterhub.alerts.intent"), "on");
});

test("disableAlerts clears up locally, needs no session, and never throws", async () => {
  await client.ensureSubscribed();
  store.set("belterhub.alerts.prefs", "{}");
  calls = [];
  (await import("../lib/session-client")).setAccessToken(null);
  await client.disableAlerts();
  assert.deepEqual([current, calls.length], [null, 0]);
  assert.equal(store.has("belterhub.alerts.prefs"), false);
  assert.equal(store.has("belterhub.alerts.endpoint"), false);
  assert.equal(store.get("belterhub.alerts.intent"), "off");
  current = subscription("https://push/stuck");
  current.unsubscribe = async () => { throw new Error("nope"); };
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
