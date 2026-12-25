// Loads public/sw.js in a node vm with a fake worker scope, so what's tested is
// the exact file phones download.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const ORIGIN = "https://board.example";
const source = readFileSync(join(import.meta.dirname, "../public/sw.js"), "utf8");

interface FakeClient {
  url: string; focused?: boolean; visibilityState?: string; frameType?: string;
  messages: any[]; focus: () => Promise<any>; navigate: (url: string) => Promise<any>;
  postMessage: (data: any, transfer?: any[]) => void;
}

function worker(opts: { fetch?: typeof fetch; subscription?: any; subscribe?: () => any } = {}) {
  const handlers = new Map<string, (e: any) => void>();
  const log: string[] = [];
  const shown: { title: string; options: any }[] = [];
  const clients: FakeClient[] = [];
  const scope: any = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, fn: any) => handlers.set(type, fn),
    skipWaiting: async () => {},
    registration: {
      showNotification: async (title: string, options: any = {}) => {
        // The real method rejects this combination.
        if (options.renotify && !options.tag) throw new TypeError("renotify needs a tag");
        shown.push({ title, options });
      },
      pushManager: {
        getSubscription: async () => opts.subscription ?? null,
        subscribe: async () => { log.push("subscribe"); return opts.subscribe?.(); },
      },
    },
    clients: {
      claim: async () => {},
      matchAll: async (q: any) => { assert.equal(q.includeUncontrolled, true); return clients; },
      openWindow: async (url: string) => { log.push(`open ${url}`); return {}; },
    },
  };
  scope.self = scope;
  vm.runInNewContext(source, {
    ...scope, self: scope, URL, console, MessageChannel, AbortSignal,
    // Shrinks the reply wait so the silent-client cases don't sleep for real.
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 20)), clearTimeout,
    fetch: opts.fetch ?? (async () => { throw new Error("no network"); }),
  });
  return {
    log, shown, clients,
    add(url: string, over: Partial<FakeClient> & { repliesFrom?: string } = {}) {
      const { repliesFrom, ...rest } = over;
      const c: FakeClient = {
        url: ORIGIN + url, messages: [],
        focus: async () => { log.push(`focus ${url}`); return c; },
        navigate: async (to) => { log.push(`navigate ${url} -> ${to}`); return c; },
        postMessage: (data, transfer) => {
          c.messages.push(data);
          if (repliesFrom !== undefined) transfer?.[0]?.postMessage({ path: repliesFrom });
          for (const port of transfer ?? []) port.close();
        },
        ...rest,
      };
      clients.push(c);
      return c;
    },
    async fire(type: string, event: any = {}) {
      const waits: Promise<any>[] = [];
      handlers.get(type)!({ ...event, waitUntil: (p: Promise<any>) => waits.push(p) });
      await Promise.all(waits);
    },
    tap(url: string) {
      return this.fire("notificationclick", { notification: { close() {}, data: { url } } });
    },
  };
}
const opened = (c: FakeClient) => c.messages.filter((m) => m.type === "open-incident").map((m) => m.incidentNo);

test("push always shows something, whatever the payload", async () => {
  const sw = worker();
  await sw.fire("push", { data: { json: () => ({ title: "Grass fire", body: "RINGWOOD RD", url: "/?incident=26-1", tag: "26-1" }) } });
  assert.equal(sw.shown[0].title, "Grass fire");
  assert.equal(sw.shown[0].options.tag, "26-1");
  assert.equal(sw.shown[0].options.renotify, true);
  // Untagged used to throw (renotify without a tag), so nothing appeared at all.
  await sw.fire("push", { data: { json: () => ({ title: "No tag" }) } });
  await sw.fire("push", { data: { json: () => null } });
  await sw.fire("push", { data: { json: () => { throw new Error("bad"); }, text: () => "plain text" } });
  await sw.fire("push", { data: null });
  assert.equal(sw.shown.length, 5);
  assert.equal(sw.shown[3].options.body, "plain text");
});

test("push tells open windows it was shown, so a test alert can prove arrival", async () => {
  const sw = worker();
  const c = sw.add("/map");
  await sw.fire("push", { data: { json: () => ({ title: "Test", tag: "test:abc" }) } });
  assert.equal(c.messages[0].type, "push-shown");
  assert.equal(c.messages[0].tag, "test:abc");
});

test("tap: an open board gets the message and no reload", async () => {
  const sw = worker();
  const board = sw.add("/", { repliesFrom: "/" });
  await sw.tap("/?incident=26-1");
  assert.deepEqual(opened(board), ["26-1"]);
  assert.deepEqual(sw.log, ["focus /"]);
});

for (const path of ["/map", "/raw", "/admin"]) {
  test(`tap: a window on ${path} is navigated, never messaged`, async () => {
    const sw = worker();
    const c = sw.add(path);
    await sw.tap("/?incident=26-1");
    assert.deepEqual(opened(c), []);
    assert.deepEqual(sw.log, [`navigate ${path} -> ${ORIGIN}/?incident=26-1`, `focus ${path}`]);
  });
}

test("tap: the board window is preferred over a focused map", async () => {
  const sw = worker();
  const map = sw.add("/map", { focused: true });
  const board = sw.add("/", { repliesFrom: "/" });
  await sw.tap("/?incident=26-1");
  assert.deepEqual(opened(board), ["26-1"]);
  assert.deepEqual(opened(map), []);
});

test("tap: a client that says / but has moved to the map is navigated", async () => {
  // Client.url is the *creation* URL in Safari: launching at / and moving to
  // /map in-app still reports /.
  const sw = worker();
  sw.add("/", { repliesFrom: "/map" });
  await sw.tap("/?incident=26-1");
  assert.deepEqual(sw.log, ["focus /", `navigate / -> ${ORIGIN}/?incident=26-1`, "focus /"]);
});

test("tap: a board that never answers (still loading, signed out) is navigated", async () => {
  const sw = worker();
  sw.add("/");
  await sw.tap("/?incident=26-1");
  assert.ok(sw.log.includes(`navigate / -> ${ORIGIN}/?incident=26-1`));
});

test("tap: navigate() refusing falls through to the next window, then a new one", async () => {
  const sw = worker();
  const refuse = async () => { throw new TypeError("not controlled"); };
  sw.add("/map", { navigate: refuse });
  sw.add("/raw");
  await sw.tap("/?incident=26-1");
  assert.deepEqual(sw.log, [`navigate /raw -> ${ORIGIN}/?incident=26-1`, "focus /raw"]);

  const alone = worker();
  alone.add("/map", { navigate: refuse });
  await alone.tap("/?incident=26-1");
  assert.deepEqual(alone.log, [`open ${ORIGIN}/?incident=26-1`]);
});

test("tap: focus() refusing still lands on the job", async () => {
  const sw = worker();
  sw.add("/map", { focus: async () => { throw new Error("no activation"); } });
  await sw.tap("/?incident=26-1");
  assert.deepEqual(sw.log, [`navigate /map -> ${ORIGIN}/?incident=26-1`]);
});

test("tap: nothing open opens the deep link on this origin", async () => {
  const sw = worker();
  await sw.tap("https://alias.example/?incident=26-1");
  assert.deepEqual(sw.log, [`open ${ORIGIN}/?incident=26-1`]);
});

test("tap: a notice with no job just brings the app forward", async () => {
  const sw = worker();
  const c = sw.add("/map");
  await sw.tap("/");
  assert.deepEqual(opened(c), []);
  assert.deepEqual(sw.log, ["focus /map"]);
});

const fresh = { endpoint: "https://fcm.googleapis.com/fcm/send/new", toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/new", keys: {} }) };

test("pushsubscriptionchange renews through the session cookie", async () => {
  const calls: { url: string; init: any }[] = [];
  const sw = worker({
    subscribe: () => fresh,
    fetch: (async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, json: async () => ({ accessToken: "jwt" }) };
    }) as any,
  });
  const c = sw.add("/");
  await sw.fire("pushsubscriptionchange", { oldSubscription: { options: { applicationServerKey: new ArrayBuffer(65) } } });
  assert.deepEqual(calls.map((x) => x.url), ["/api/session", "/api/push/subscribe"]);
  assert.equal(calls[1].init.headers.Authorization, "Bearer jwt");
  assert.deepEqual(JSON.parse(calls[1].init.body), { ...fresh.toJSON(), renew: true });
  assert.ok(c.messages.some((m) => m.type === "push-subscription-changed"));
});

test("pushsubscriptionchange without a session or key leaves it to the next open", async () => {
  const offline = worker({ subscribe: () => fresh });
  await offline.fire("pushsubscriptionchange", { oldSubscription: { options: { applicationServerKey: new ArrayBuffer(65) } } });
  const keyless = worker({ subscribe: () => fresh });
  await keyless.fire("pushsubscriptionchange", {});
  assert.deepEqual(keyless.log, []);
});
