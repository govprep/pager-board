import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "../test/health-fakedb";
import { loadPushCounts } from "./health-push";

const NOW = Date.parse("2026-12-25T03:00:00Z"), MIN = 60_000, DAY = 24 * 60 * MIN;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const row = (o: object) => ({ kind: "new", status: "sent", attempts: 1, created_at: at(10 * MIN), sent_at: null, expires_at: at(-20 * MIN), ...o });

test("seeded rows were never sent by us: not counted, not timed", async () => {
  const { db, tables } = fakeDb();
  const seeded = row({ attempts: 0, payload: {}, created_at: at(MIN), sent_at: at(300 * MIN), expires_at: at(MIN) });
  tables.push_deliveries.push(seeded, { ...seeded }, { ...seeded });
  assert.deepEqual(await loadPushCounts(db, NOW, DAY),
    { sent: 0, failed: 0, expired: 0, pending: 0, oldestPendingSeconds: null, medianLatencySeconds: null });
  tables.push_deliveries.push(row({ sent_at: at(10 * MIN - 3000) }));
  const c = await loadPushCounts(db, NOW, DAY);
  assert.deepEqual([c.sent, c.medianLatencySeconds], [1, 3]);
});

test("median is new/update only; overdue pending rows count as missed", async () => {
  const { db, tables } = fakeDb();
  tables.push_deliveries.push(
    row({ sent_at: at(10 * MIN - 2000) }),
    row({ kind: "update", sent_at: at(10 * MIN - 5000) }),
    row({ kind: "test", sent_at: at(0) }),
    row({ kind: "broadcast", sent_at: at(0) }),
    row({ status: "failed" }),
    row({ status: "expired", expires_at: at(MIN) }),
    row({ status: "pending", expires_at: at(MIN) }),
    row({ status: "suppressed" }),
    row({ status: "pending", created_at: at(15 * MIN) }),
    row({ created_at: at(2 * DAY), sent_at: at(2 * DAY) }),
  );
  assert.deepEqual(await loadPushCounts(db, NOW, DAY),
    { sent: 4, failed: 1, expired: 2, pending: 1, oldestPendingSeconds: 900, medianLatencySeconds: 3.5 });
});

test("a database error is thrown, not reported as zero", async () => {
  const q: any = new Proxy({}, { get: (_t, k) => k === "then" ? (ok: any) => ok({ data: null, count: null, error: { message: "down" } }) : () => q });
  await assert.rejects(loadPushCounts({ from: () => q } as never, NOW, DAY), /down/);
});
