// Who gets alerted, and exactly how often.
//
// Registered twice: against the in-memory fake (feeder/push.test.ts) and against real
// Postgres (test/push.sql.test.ts).

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { captureSends, httpError, type TestDb } from "./push-testkit";
import { flushPushes, pushPending, startPushDelivery } from "./push";
import { explainJob } from "./push-report";
import { sydneyMinutes } from "./push-rules";

export function fanOutScenarios(makeDb: () => Promise<TestDb>): void {
  let t: TestDb;
  before(async () => { t = await makeDb(); });
  after(() => t.close());
  beforeEach(() => t.reset());

  const PEARSONS_THIN = "SHBURRA - 26-138974 - Grass Fire - PEARSONS LANE, ILLAWARRA HIGHWAY, ROBERTSON";
  const PEARSONS_FULL =
    "SHBURRA - 26-138974 - Grass - FIRECALL - PEARSONS LANE,ILLAWARRA HWY,ROBERTSON,WINGECARRIBEE (NSW),2577 - [150.56984,-34.58979]";
  const RINGWOOD = (unit: string) => `${unit} - 26-000001 - Structure fire - FIRECALL - RINGWOOD RD,WONGA PARK,KIAMA (NSW),2533`;
  const FRNSW = (station: string) => `FRINC TYPE: HOUSE FIRE TURNOUT: ${station} INC: 155212-25122026`;

  const narrowed = (lgas: string[] = [], stations: string[] = []) => ({ alert_all: false, lgas, stations });
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  async function push(db: ReturnType<typeof t.client>, ...pages: Array<{ id: string; incident_no: string }>) {
    await pushPending(db, pages);
    await flushPushes(db);
  }

  test("replay of 26-138974: the area arrives on the second copy of the same row", async () => {
    await t.device("wingecarribee", narrowed(["WINGECARRIBEE"]));
    await t.device("everything");
    await t.device("kiama", narrowed(["KIAMA"]));
    const sent = captureSends();
    const db = t.client();

    await push(db, await t.page(PEARSONS_THIN));
    assert.deepEqual(sent.map((s) => s.to), ["everything"]);
    assert.ok((await t.rows("incidents"))[0].pushed_at, "the thin copy is stamped");

    await push(db, await t.page(PEARSONS_FULL));
    assert.equal((await t.rows("incidents")).length, 1, "both copies are one row");
    assert.deepEqual(sent.map((s) => [s.to, s.title.slice(0, 2)]), [["everything", "🚨"], ["wingecarribee", "🚨"]]);
    assert.match(sent[1].body, /^PEARSONS LANE,ILLAWARRA HWY,ROBERTSON,WINGECARRIBEE/);
    assert.equal(sent[1].url, "/?incident=26-138974");
    assert.equal(sent[1].tag, "26-138974");

    // The same page from three more sources changes nothing.
    for (let i = 0; i < 3; i++) await push(db, await t.page(PEARSONS_FULL));
    assert.equal(sent.length, 2);
  });

  test("the same replay with both copies landing at once still alerts each device once", async () => {
    await t.device("wingecarribee", narrowed(["WINGECARRIBEE"]));
    await t.device("everything");
    const sent = captureSends(() => new Promise((r) => setTimeout(r, 20)));
    const db = t.client();
    const thin = await t.page(PEARSONS_THIN);
    const first = pushPending(db, [thin]);
    const full = await t.page(PEARSONS_FULL);
    await Promise.all([first, pushPending(db, [full])]);
    await flushPushes(db);
    assert.deepEqual(sent.map((s) => s.to).sort(), ["everything", "wingecarribee"]);
  });

  test("a station added later alerts that station's watcher, and tells earlier followers of the unit", async () => {
    await t.device("w428", narrowed([], ["428"]));
    await t.device("w357", narrowed([], ["357"]));
    await t.device("everything");
    const sent = captureSends();
    const db = t.client();

    await push(db, await t.page(FRNSW("428")));
    assert.deepEqual(sent.map((s) => s.to).sort(), ["everything", "w428"]);
    sent.length = 0;

    await push(db, await t.page(FRNSW("0357")));
    assert.deepEqual(sent.map((s) => [s.to, s.title.slice(0, 2)]).sort(), [["w357", "🚨"], ["w428", "🚒"]]);
    // FRNSW pages have no address, so the title has to say which station.
    assert.match(sent.find((s) => s.to === "w357")!.title, /HOUSE FIRE · 357/);
  });

  test("pages of one new job collapse, in a batch or concurrently", async () => {
    await t.device("everything");
    const sent = captureSends();
    const db = t.client();
    const pages = [await t.page(RINGWOOD("CMEASCR1")), await t.page(RINGWOOD("CMLLAND1"))];
    await Promise.all(pages.map((p) => pushPending(db, [p])));
    await flushPushes(db);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body, "RINGWOOD RD,WONGA PARK,KIAMA (NSW),2533");
    assert.equal((await t.rows("incidents", { pushed_at: null })).length, 0);
  });

  test("two processes evaluating and sending at once ring each phone once", async () => {
    for (let i = 0; i < 12; i++) await t.device(`d${i}`);
    const sent = captureSends(() => new Promise((r) => setTimeout(r, 10)));
    const [a, b] = [t.client(), t.client()];
    const page = await t.page(RINGWOOD("CMEASCR1"));
    await Promise.all([push(a, page), push(b, page)]);
    assert.equal(sent.length, 12);
    assert.equal(new Set(sent.map((s) => s.to)).size, 12);
  });

  test("unit additions: followers only, appliances only, and unfollowing sticks", async () => {
    await t.device("kiama", narrowed(["KIAMA"]));
    await t.device("quit", narrowed(["KIAMA"]));
    await t.device("everything");
    const outsider = narrowed(["YASS VALLEY"]);
    await t.device("outsider", outsider);
    const sent = captureSends();
    const db = t.client();

    await push(db, await t.page(RINGWOOD("CMEASCR1")));
    assert.deepEqual((await t.rows("incident_subscriptions")).map((r) => r.endpoint),
      ["https://fcm.googleapis.com/kiama", "https://fcm.googleapis.com/quit"], "narrowed devices follow, alert-everything doesn't");
    await t.remove("incident_subscriptions", { endpoint: "https://fcm.googleapis.com/quit" });
    await t.insert("incident_subscriptions", { incident_no: "26-000001", endpoint: "https://fcm.googleapis.com/outsider" });
    sent.length = 0;

    await push(db, await t.page(RINGWOOD("SHDO")));
    assert.equal(sent.length, 0, "a duty officer isn't news");

    await push(db, await t.page(RINGWOOD("CMLLAND1")), await t.page(RINGWOOD("CMWONGA1")));
    assert.deepEqual(sent.map((s) => s.to).sort(), ["kiama", "outsider"]);
    assert.equal(sent[0].body, "CMLLAND1, CMWONGA1 were added to RINGWOOD RD");
    assert.equal((await t.rows("incident_subscriptions", { endpoint: "https://fcm.googleapis.com/quit" })).length, 0);
  });

  test("stale pages never ring, but are stamped", async () => {
    await t.device("everything");
    const sent = captureSends();
    await push(t.client(), await t.page(RINGWOOD("CMEASCR1"), { received_at: ago(31) }));
    assert.equal(sent.length, 0);
    assert.deepEqual(await t.ledger(), []);
    assert.equal((await t.rows("incidents", { pushed_at: null })).length, 0);
  });

  test("revoked devices, revoked members and unowned subscriptions hear nothing", async () => {
    await t.device("live");
    const device = await t.device("revoked-device");
    const member = await t.device("revoked-member");
    await t.device("unowned");
    await t.update("member_devices", { id: device }, { revoked_at: ago(0) });
    await t.update("members", { label: "revoked-member" }, { revoked_at: ago(0) });
    await t.update("push_subscriptions", { endpoint: "https://fcm.googleapis.com/unowned" }, { device_id: null });
    for (const who of ["live", "revoked-device", "revoked-member", "unowned"]) {
      await t.insert("incident_subscriptions", { incident_no: "26-000001", endpoint: `https://fcm.googleapis.com/${who}` });
    }
    const sent = captureSends();
    const db = t.client();
    await push(db, await t.page(RINGWOOD("CMEASCR1")));
    await push(db, await t.page(RINGWOOD("CMLLAND1")));
    assert.deepEqual(sent.map((s) => s.to), ["live", "live"]);

    // Revoked after queueing: caught at send time.
    await t.insert("push_deliveries", { device_id: member, group_key: "g", kind: "new", dedupe_key: "late", expires_at: ago(-60) });
    await flushPushes(db);
    assert.equal(sent.length, 2);
    assert.equal((await t.rows("push_deliveries", { dedupe_key: "late" }))[0].status, "failed");
  });

  test("the alert carries the highest nearby FBI, and only when there is one", async () => {
    await t.device("everything");
    const sent = captureSends();
    const db = t.client();
    // The higher figure is deliberately the secondary one.
    await push(db, await t.page(RINGWOOD("CMEASCR1"), { primary_fbi: 7, secondary_fbi: 23, fbi_station: "GOSFORD AWS" }));
    await push(db, await t.page(FRNSW("428")));
    assert.match(sent[0].body, /^RINGWOOD RD.* · HIGHEST NEARBY FBI 23$/);
    assert.doesNotMatch(sent[1].body, /FBI/);
  });

  test("quiet hours hold back jobs, for good, but not a test push", async () => {
    const minute = sydneyMinutes(new Date());
    const id = await t.device("sleeper", { quiet_start: (minute + 1430) % 1440, quiet_end: (minute + 10) % 1440 });
    const sent = captureSends();
    const db = t.client();
    const page = await t.page(RINGWOOD("CMEASCR1"));
    await push(db, page);
    assert.deepEqual(await t.ledger(), [["sleeper", "new", "suppressed"]]);

    await t.update("push_subscriptions", {}, { quiet_start: null, quiet_end: null });
    await push(db, page);
    assert.equal(sent.length, 0, "waking up doesn't replay the night");

    await t.insert("push_deliveries", {
      device_id: id, group_key: "test", kind: "test", dedupe_key: "test:1",
      payload: { title: "Test", body: "ok", url: "/", tag: "test" }, expires_at: ago(-5),
    });
    await flushPushes(db);
    assert.deepEqual(sent.map((s) => s.title), ["Test"]);
  });

  test("a crash after queueing: the send happens on restart, with no second alert or bogus update", async () => {
    await t.device("kiama", narrowed(["KIAMA"]));
    const sent = captureSends();
    // This process dies having written the ledger: no claim, no pushed_at stamp.
    const dying = t.client((what) => {
      if (what === "update incidents" || what.startsWith("rpc")) throw new Error("process died");
    });
    await pushPending(dying, [await t.page(RINGWOOD("CMEASCR1"))]);
    assert.deepEqual(await t.ledger(), [["kiama", "new", "pending"]]);
    assert.equal(sent.length, 0);

    const db = t.client();
    const stop = startPushDelivery(db);
    await until(async () => (await t.rows("incidents", { pushed_at: null })).length === 0);
    await flushPushes(db);
    stop();
    assert.deepEqual(sent.map((s) => s.title.slice(0, 2)), ["🚨"]);
    assert.deepEqual(await t.ledger(), [["kiama", "new", "sent"]]);
  });

  test("a crash between storing the fuller copy and evaluating it is made good on restart", async () => {
    await t.device("wingecarribee", narrowed(["WINGECARRIBEE"]));
    await t.device("everything");
    // The previous feeder handled the thin copy; the full one was only stored.
    await t.page(PEARSONS_THIN);
    await t.update("incidents", {}, { pushed_at: ago(0) });
    await t.page(PEARSONS_FULL);
    const sent = captureSends();
    const db = t.client();
    const stop = startPushDelivery(db);
    await until(async () => (await t.ledger()).length === 2);
    await flushPushes(db);
    stop();
    // "everything" was already told by the old feeder, and is seeded as such.
    assert.deepEqual(sent.map((s) => s.to), ["wingecarribee"]);
  });

  test("after a restart, following a job is not taken as proof of having been alerted", async () => {
    await t.device("wingecarribee", narrowed(["WINGECARRIBEE"]));
    await t.device("everything");
    captureSends();
    await push(t.client(), await t.page(RINGWOOD("CMEASCR1"))); // this feeder is past the switch-over
    // Followed by hand, or by a process that died before saving the alert itself.
    await t.page(PEARSONS_THIN);
    await t.update("incidents", {}, { pushed_at: ago(0) });
    await t.insert("incident_subscriptions", { incident_no: "26-138974", endpoint: (await t.rows("push_subscriptions"))[0].endpoint });
    await t.page(PEARSONS_FULL);
    const sent = captureSends();
    const db = t.client(); // a new process
    const stop = startPushDelivery(db);
    await until(async () => (await t.ledger()).some(([who, kind]) => who === "wingecarribee" && kind === "new"));
    await flushPushes(db);
    stop();
    assert.ok(sent.some((s) => s.to === "wingecarribee" && s.tag === "26-138974"));
  });

  test("a failed evaluation is kept and retried, even though the page was already stamped", async () => {
    await t.device("wingecarribee", narrowed(["WINGECARRIBEE"]));
    const sent = captureSends();
    let down = false;
    const db = t.client((what) => { if (down && what === "select push_deliveries") throw new Error("database blip"); });
    await push(db, await t.page(PEARSONS_THIN));
    down = true;
    await push(db, await t.page(PEARSONS_FULL));
    assert.equal(sent.length, 0);
    down = false;
    await push(db, await t.page(RINGWOOD("CMEASCR1"))); // any later traffic
    assert.deepEqual(sent.map((s) => [s.to, s.tag]), [["wingecarribee", "26-138974"]]);
  });

  test("one device vanishing mid-evaluation doesn't cost the others their alert", async () => {
    await t.device("stays");
    const leaving = await t.device("leaves");
    const sent = captureSends();
    let gone = false;
    const db = t.client(async (what) => {
      if (what !== "upsert push_deliveries" || gone) return;
      gone = true;
      await t.remove("member_devices", { id: leaving });
    });
    await push(db, await t.page(RINGWOOD("CMEASCR1")));
    assert.deepEqual(sent.map((s) => s.to), ["stays"]);
  });

  test("`alerts check` shows the ledger, and why the rest heard nothing", async () => {
    await t.device("wingecarribee", narrowed(["WINGECARRIBEE"]));
    await t.device("kiama", narrowed(["KIAMA"]));
    await t.device("dead");
    captureSends((to) => { if (to === "dead") throw httpError(403); });
    const db = t.client();
    await push(db, await t.page(PEARSONS_FULL));
    const text = (await explainJob(db, "26-138974")).join("\n");
    assert.match(text, /matches on: LGA WINGECARRIBEE/);
    assert.match(text, /wingecarribee {2}— .*\n\s+new SENT · at \S+ \(0s after queueing\)/);
    assert.match(text, /kiama .*\n\s+no new-incident alert: job is in WINGECARRIBEE; device watches KIAMA/);
    assert.match(text, /dead {2}— .*\n\s+new FAILED .*HTTP 403/);
    assert.deepEqual(await explainJob(db, "26-138974-SHBURRA"), await explainJob(db, "26-138974"));
    assert.match((await explainJob(db, "nope"))[0], /No incident/);
  });

  async function until(done: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
      if (await done()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("condition never became true");
  }
}
