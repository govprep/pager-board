// Section 5 of public/sw.js: what the app opens with when there is no connection,
// and that a deploy is never stuck behind it. Same approach as sw-behaviour.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const ORIGIN = "https://board.example";
const source = readFileSync(join(import.meta.dirname, "../public/sw.js"), "utf8");
const page = (build: string) =>
  `<link href="/_next/static/${build}.css?a=1&amp;b=2"><script src="/_next/static/${build}.js"></script>` +
  `<script>self.__next_f.push([1,"[\\"/_next/static/${build}-gate.js\\"]"])</script>`;

type Net = (path: string) => Response | Promise<Response>;

/** Cache Storage as far as the worker uses it. Shared by `stores` across workers. */
function cacheStorage(stores: Map<string, Map<string, Response>>) {
  const href = (r: string | { url: string }) => new URL(typeof r === "string" ? r : r.url, ORIGIN).href;
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const held = stores.get(name)!;
    return {
      match: async (r: string) => held.get(href(r))?.clone(),
      put: async (r: string, res: Response) => { held.set(href(r), res); },
      delete: async (r: { url: string }) => held.delete(href(r)),
      keys: async () => [...held.keys()].map((url) => ({ url })),
    };
  };
  return { open, keys: async () => [...stores.keys()], delete: async (n: string) => stores.delete(n) };
}

function worker(net: Net, stores = new Map<string, Map<string, Response>>()) {
  const handlers = new Map<string, ((e: any) => void)[]>();
  const asked: string[] = [];
  const w = { net, kept: () => [...(stores.get("belterhub-offline-v1")?.keys() ?? [])].map((u) => u.slice(ORIGIN.length)).sort() };
  const scope: any = {
    location: new URL(`${ORIGIN}/sw.js`), caches: cacheStorage(stores),
    addEventListener: (type: string, fn: any) => handlers.set(type, [...(handlers.get(type) ?? []), fn]),
    skipWaiting: async () => {}, clients: { claim: async () => {} },
  };
  vm.runInNewContext(source, {
    self: scope, URL, Response, Headers, console, clearTimeout,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 30)),
    fetch: async (r: string | { url: string }) => {
      const path = (typeof r === "string" ? r : r.url).replace(ORIGIN, "");
      asked.push(path);
      return w.net(path);
    },
  });
  async function fire(type: string, event: any = {}) {
    const waits: Promise<any>[] = [];
    let answer: Promise<Response> | undefined;
    for (const fn of handlers.get(type)!) {
      fn({ ...event, waitUntil: (p: Promise<any>) => waits.push(p), respondWith: (p: Promise<Response>) => { answer = p; } });
    }
    // Attached now, so a rejection isn't reported before the test looks at it.
    const settled = answer && answer.then((res) => ({ res }), (error) => ({ error }));
    await Promise.all(waits);
    return settled as Promise<{ res?: Response; error?: unknown }> | undefined;
  }
  return {
    asked, kept: w.kept, get net() { return w.net; }, set net(next: Net) { w.net = next; },
    install: async () => { await fire("install"); await fire("activate"); },
    open: (path: string) => fire("fetch", { request: { url: ORIGIN + path, method: "GET", mode: "navigate" } }),
    get: (path: string, over: object = {}) => fire("fetch", { request: { url: new URL(path, ORIGIN).href, method: "GET", mode: "cors", ...over } }),
  };
}
const html = (body: string, init: ResponseInit = {}) =>
  new Response(body, { ...init, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'self'", ...init.headers } });
/** A deployed build: its page, and only its own files. */
const site = (build: string): Net => (path) => {
  if (path === "/" || path.startsWith("/?") || path === "/map") return html(page(build));
  if (path === "/logo.jpg" || path.startsWith(`/_next/static/${build}`)) return new Response(`${path} file`);
  return new Response("missing", { status: 404 });
};
const offline: Net = () => { throw new TypeError("Failed to fetch"); };
const filesOf = (build: string) =>
  ["/", `/_next/static/${build}-gate.js`, `/_next/static/${build}.css?a=1&b=2`, `/_next/static/${build}.js`, "/logo.jpg"].sort();

test("after installing, the app opens offline with every file its page names", async () => {
  const sw = worker(site("one"));
  await sw.install();
  assert.deepEqual(sw.kept(), filesOf("one"));
  sw.net = offline;
  const opened = (await sw.open("/"))!.res!;
  assert.equal(await opened.text(), page("one"));
  assert.match(opened.headers.get("content-security-policy") ?? "", /default-src/);
  assert.equal(await (await sw.get("/_next/static/one.js"))!.res!.text(), "/_next/static/one.js file");
  // A notification tapped offline still opens the board.
  assert.equal(await (await sw.open("/?incident=26-1"))!.res!.text(), page("one"));
});

test("a new deploy is served at once, replaces the old copy and leaves nothing of it", async () => {
  const sw = worker(site("one"));
  await sw.install();
  sw.net = site("two");
  assert.equal(await (await sw.open("/"))!.res!.text(), page("two"));
  assert.deepEqual(sw.kept(), filesOf("two"));
});

test("a deploy that only half arrives leaves the old copy whole", async () => {
  const sw = worker(site("one"));
  await sw.install();
  sw.net = (path) => (path === "/_next/static/two.js" ? offline(path) : site("two")(path));
  assert.equal(await (await sw.open("/"))!.res!.text(), page("two"));
  sw.net = offline;
  assert.equal(await (await sw.open("/"))!.res!.text(), page("one"));
  assert.ok(filesOf("one").every((file) => sw.kept().includes(file)));
});

test("a connection that never answers falls back; with nothing kept it goes on waiting", async () => {
  const sw = worker(site("one"));
  await sw.install();
  let answer = (_: Response) => {};
  sw.net = () => new Promise((resolve) => { answer = resolve; });
  const opening = sw.open("/?incident=26-1");
  assert.equal(await (await opening)!.res!.text(), page("one"));

  const empty = worker(() => new Promise((resolve) => { answer = resolve; }));
  const waiting = empty.open("/?incident=26-1");
  setTimeout(() => answer(html("late")), 60);
  assert.equal(await (await waiting)!.res!.text(), "late");
});

test("the API is never answered or kept, nor anything that isn't a plain read of this site", async () => {
  const sw = worker(site("one"));
  await sw.install();
  sw.asked.length = 0;
  for (const path of ["/api/incidents?limit=200", "/api/session", "/map?_rsc=x", "/manifest.webmanifest", "https://api.mapbox.com/_next/static/x.js"]) {
    assert.equal(await sw.get(path), undefined, path);
  }
  assert.equal(await sw.get("/api/x", { mode: "navigate" }), undefined);
  assert.equal(await sw.get("/_next/static/one.js", { method: "POST" }), undefined);
  assert.deepEqual(sw.asked, []);
  assert.ok(!sw.kept().some((path) => path.startsWith("/api")));
});

test("an address with a query is never kept: it can hold an invite code", async () => {
  const sw = worker(site("one"));
  await sw.open("/?code=SECRET");
  assert.deepEqual(sw.kept(), []);
});

test("errors, redirects and other pages are not kept as the board", async () => {
  for (const reply of [
    () => html("broken", { status: 500 }),
    () => html("no", { status: 403 }),
    () => new Response("{}", { headers: { "Content-Type": "application/json" } }),
    () => Object.defineProperty(html("login"), "redirected", { value: true }),
  ]) {
    const sw = worker(site("one"));
    await sw.install();
    sw.net = reply;
    await sw.open("/");
    sw.net = offline;
    assert.equal(await (await sw.open("/"))!.res!.text(), page("one"));
  }
});

test("a server fault shows the kept board, but a refusal or a redirect is passed on", async () => {
  const sw = worker(site("one"));
  await sw.install();
  sw.net = () => html("broken", { status: 503 });
  assert.equal(await (await sw.open("/"))!.res!.text(), page("one"));
  sw.net = () => html("checkpoint", { status: 403 });
  assert.equal(await (await sw.open("/"))!.res!.text(), "checkpoint");
  // How a worker sees a redirect while navigating.
  const redirect = Object.defineProperties(new Response(null), { status: { value: 0 }, type: { value: "opaqueredirect" }, ok: { value: false } });
  sw.net = () => redirect;
  assert.equal((await sw.open("/"))!.res, redirect);
});

test("other pages go to the board offline, or fail plainly with nothing kept", async () => {
  const sw = worker(site("one"));
  await sw.install();
  assert.equal(await (await sw.open("/map"))!.res!.text(), page("one"));
  sw.net = offline;
  const res = (await sw.open("/map"))!.res!;
  assert.deepEqual([res.status, res.headers.get("location")], [302, `${ORIGIN}/`]);
  assert.ok((await worker(offline).open("/map"))!.error);
  assert.ok((await worker(offline).open("/"))!.error);
});

test("installing offline still installs, and activating drops only our own old copies", async () => {
  const stores = new Map([["belterhub-offline-v0", new Map()], ["somebody-elses", new Map()]]);
  const sw = worker(offline, stores);
  await sw.install();
  assert.deepEqual([...stores.keys()].filter((n) => n !== "belterhub-offline-v1"), ["somebody-elses"]);
});
