// The console's map routes as a signed-in member, with everything upstream faked.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SERVICE_ROLE_KEY = "local-test-service-key";
process.env.SUPABASE_JWT_SECRET = "local-only-test-secret-32-characters-minimum";

let upstream: (url: URL) => Response | Promise<Response>;
let asked: URL[];
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  // The one question the session check asks.
  if (url.hostname === "127.0.0.1") return Response.json(url.pathname.endsWith("/member_devices") ? [{ id: "A", is_admin: false, member: { id: "m" } }] : []);
  asked.push(url);
  return upstream(url);
};
const logged: string[] = [];
console.error = (...parts: unknown[]) => { logged.push(parts.join(" ")); };

beforeEach(() => {
  asked = [];
  logged.length = 0;
  process.env.XWEATHER_CLIENT_ID = "xw-id";
  process.env.XWEATHER_CLIENT_SECRET = "xw-secret";
});

async function get(route: { GET: (req: Request) => Promise<Response> }, query = "") {
  const { mintAccessToken } = await import("../lib/access");
  const res = await route.GET(new Request(`http://localhost/x${query}`, { headers: { Authorization: `Bearer ${await mintAccessToken("A")}` } }));
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  return res;
}
const digits = (time: number, length: number) => new Date(time).toISOString().replace(/\D/g, "").slice(0, length);

test("Xweather radar comes back recoloured, with a hash, at the smaller size if that is all there is", async () => {
  const route = await import("../app/api/console/radar/xweather/route");
  const green = await sharp({ create: { width: 2, height: 1, channels: 4, background: { r: 30, g: 180, b: 70, alpha: 1 } } }).png().toBuffer();
  upstream = (url) => url.pathname.includes("1152x576") ? new Response("too big", { status: 403 })
    : new Response(new Uint8Array(green), { headers: { "Content-Type": "image/png" } });
  const res = await get(route, `?time=${digits(Date.now() - 60_000, 14)}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("x-radar-frame-hash") ?? "", /^[0-9a-f]{64}$/);
  const pixels = await sharp(Buffer.from(await res.arrayBuffer())).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...pixels.subarray(0, 4)], [59, 133, 233, 255]);
  assert.equal(asked.length, 2);
});

test("no failure says or logs our Xweather keys", async () => {
  const radar = await import("../app/api/console/radar/xweather/route");
  const lightning = await import("../app/api/console/lightning/route");
  const query = `?time=${digits(Date.now() - 60_000, 14)}`;
  for (const fail of [(url: URL) => { throw new Error(`could not reach ${url}`); }, () => new Response("no", { status: 401 })]) {
    upstream = fail;
    const res = await get(radar, query);
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text() + logged.join(), /xw-/);
  }
  upstream = () => new Response("no", { status: 401 });
  const refused = await get(lightning);
  assert.equal(refused.status, 503);
  assert.doesNotMatch(await refused.text() + logged.join(), /xw-/);
  delete process.env.XWEATHER_CLIENT_ID;
  asked = [];
  assert.equal((await get(radar, query)).status, 503);
  assert.equal((await get(lightning)).status, 503);
  assert.equal(asked.length, 0, "nothing is asked for without keys");
});

test("a time outside the live window is refused without asking upstream", async () => {
  const radar = await import("../app/api/console/radar/xweather/route");
  const frame = await import("../app/api/console/radar/frame/route");
  assert.equal((await get(radar, `?time=${digits(Date.now() - 60 * 60_000, 14)}`)).status, 400);
  assert.equal((await get(radar, "?time=../../secret")).status, 400);
  assert.equal((await get(frame, "?stamp=202001010000")).status, 400);
  assert.equal(asked.length, 0);
});

test("lightning is asked for once however many screens want it", async () => {
  const route = await import("../app/api/console/lightning/route");
  upstream = () => Response.json({ success: true, response: [{ id: "a", loc: { lat: -34, long: 150 }, ob: { dateTimeISO: new Date().toISOString() } }] });
  const [one, two] = await Promise.all([get(route), get(route)]);
  assert.equal((await one.json()).flashes.length, 1);
  assert.equal((await two.json()).flashes.length, 1);
  await get(route);
  assert.equal(asked.length, 1);
});
