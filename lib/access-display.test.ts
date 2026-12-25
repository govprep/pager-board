import assert from "node:assert/strict";
import { test } from "node:test";
import { deviceName, lastSeen, searchMembers, timeAgo, type AdminDevice, type AdminMember } from "./access-display";

const device = (d: Partial<AdminDevice>): AdminDevice =>
  ({ id: "d", userAgent: null, claimedAt: "", lastSeenAt: null, revokedAt: null, isAdmin: false, alerts: false, ...d });
const member = (label: string, code: string, devices: AdminDevice[] = []): AdminMember =>
  ({ id: label, label, code, link: null, maxDevices: 3, createdAt: "", revokedAt: null, devices });
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

test("devices are named so their owner would know them", () => {
  assert.equal(deviceName(IPHONE), "iPhone · Safari");
  assert.equal(deviceName("Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36"), "Android phone · Chrome");
  assert.equal(deviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0"), "Windows PC · Edge");
  assert.equal(deviceName(null), "Unknown device");
});
test("times", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const ago = (min: number) => timeAgo(new Date(now - min * 60_000).toISOString(), now);
  assert.deepEqual([ago(0), ago(5), ago(130), ago(1500), ago(3000)], ["just now", "5 min ago", "2 h ago", "yesterday", "2 days ago"]);
  assert.match(ago(60 * 24 * 40), /2026/);
  assert.equal(timeAgo(null), "never");
});
test("last seen is the latest device; search matches name, code and device", () => {
  const jane = member("Jane S", "ABCD2345", [device({ lastSeenAt: "2026-12-01T00:00:00Z" }), device({ lastSeenAt: "2026-12-20T00:00:00+11:00", userAgent: IPHONE })]);
  const sam = member("Sam", "WXYZ6789", [device({ userAgent: IPHONE, revokedAt: "2026-01-01" })]);
  assert.equal(lastSeen(jane), "2026-12-20T00:00:00+11:00");
  assert.equal(lastSeen(member("x", "y")), null);
  const find = (q: string) => searchMembers([jane, sam], q).map((m) => m.label);
  assert.deepEqual(find(""), ["Jane S", "Sam"]);
  assert.deepEqual(find("jan"), ["Jane S"]);
  assert.deepEqual(find("wxyz"), ["Sam"]);
  assert.deepEqual(find("iphone"), ["Jane S"]);
  assert.deepEqual(find("jane sam"), []);
});
