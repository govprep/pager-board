"use client";

// Browser-side helpers for web push: enabling device notifications and following
// individual incidents for unit-added updates. Shared by EnableAlerts (the
// topbar toggle) and the incident modal's "Follow updates" button so the
// subscribe flow lives in one place.

import { DEFAULT_PREFS, validPrefsBody, type AlertPrefs } from "./alert-prefs";
import { authenticatedFetch } from "./session-client";

// The VAPID public key is safe to ship to the client; the private key stays on
// the feeder. Without it there's nothing to subscribe against.
const VAPID_PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;

// VAPID keys are base64url; the subscribe call needs them as a Uint8Array.
function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function requireSuccess(response: Response): Promise<void> {
  if (response.ok) return;
  const data = await response.json().catch(() => null);
  throw new Error(typeof data?.error === "string" ? data.error : "Unable to update alerts. Please retry.");
}

/** True when this browser can do web push at all and we have a key to use. */
export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    !!VAPID_PUBLIC_KEY &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** The current device's push subscription endpoint, or null if not subscribed. */
export async function currentEndpoint(): Promise<string | null> {
  if (!pushSupported()) return null;
  return (await currentSubscription())?.endpoint ?? null;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return (reg && (await reg.pushManager.getSubscription())) ?? null;
}

// ── What this device remembers ───────────────────────────────────────────────
// A browser can lose its subscription with no trace, so what the *owner* wanted
// has to be written down separately from what the browser currently holds.

const KEYS = {
  /** "on" | "off". Absent on devices from before alerts could be turned off. */
  intent: "belterhub.alerts.intent",
  /** The endpoint the server last confirmed holding. */
  saved: "belterhub.alerts.endpoint",
  /** Last known saved preferences: a dead endpoint takes the server's copy with it. */
  prefs: "belterhub.alerts.prefs",
} as const;
type Memory = keyof typeof KEYS;

// Backs up localStorage where it's blocked, so "off" at least holds until reload.
const fallback = new Map<Memory, string>();

function recall(key: Memory): string | null {
  try {
    return localStorage.getItem(KEYS[key]) ?? fallback.get(key) ?? null;
  } catch {
    return fallback.get(key) ?? null;
  }
}

function remember(key: Memory, value: string | null): void {
  if (value === null) fallback.delete(key);
  else fallback.set(key, value);
  try {
    if (value === null) localStorage.removeItem(KEYS[key]);
    else localStorage.setItem(KEYS[key], value);
  } catch {
    /* storage blocked: the in-memory copy stands */
  }
}

function recallPrefs(): AlertPrefs | undefined {
  try {
    return validPrefsBody(JSON.parse(recall("prefs") ?? "null")) ?? undefined;
  } catch {
    return undefined;
  }
}

// ── Subscribing ──────────────────────────────────────────────────────────────

// Subscribing, repairing and turning off all rewrite the same browser
// subscription. One at a time, or a repair in flight could undo an "off".
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

function within<T>(ms: number, work: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Turn alerts on: ask permission if needed, subscribe, and save the
 * subscription. Returns the endpoint, or null if push is unsupported or
 * permission was refused. Saving failures throw. Safe to call repeatedly: it
 * reuses a healthy subscription. Call it from a tap, because it may prompt.
 */
export async function ensureSubscribed(): Promise<string | null> {
  if (!pushSupported()) return null;
  // First, before anything is awaited: iOS only honours a permission request
  // made directly from the tap.
  if (Notification.permission === "default") await Notification.requestPermission();
  if (Notification.permission !== "granted") return null;
  remember("intent", "on");
  return inTurn(subscribeDevice);
}

/** True when the browser's subscription can't be used with the key we send with. */
function signedForAnotherKey(sub: PushSubscription): boolean {
  const key = sub.options?.applicationServerKey;
  if (!key) return false; // not every browser says; don't churn on a guess
  const have = new Uint8Array(key);
  const want = urlBase64ToUint8Array(VAPID_PUBLIC_KEY!);
  return have.length !== want.length || have.some((byte, i) => byte !== want[i]);
}

async function subscribeDevice(): Promise<string> {
  await navigator.serviceWorker.register("/sw.js");
  // `ready` never settles if the worker fails to install.
  const reg = await within(15_000, navigator.serviceWorker.ready, "Alerts couldn't start. Please retry.");

  const subscribe = () => reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY!),
  });
  const renew = async (old: PushSubscription) => {
    if (!await old.unsubscribe()) throw new Error("Unable to renew alerts. Please retry.");
    return subscribe();
  };
  const save = (sub: PushSubscription) => authenticatedFetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...sub.toJSON(),
      known: recall("saved") === sub.endpoint,
      prefs: recallPrefs(),
    }),
    signal: AbortSignal.timeout(20_000),
  });

  let sub = await reg.pushManager.getSubscription();
  // Rotating the VAPID key leaves every phone holding a subscription the feeder
  // can no longer sign for: it looks enrolled and never rings.
  if (sub && signedForAnotherKey(sub)) sub = await renew(sub);
  sub ??= await subscribe();

  let res = await save(sub);
  if (res.status === 409 || res.status === 410) {
    // 409: the endpoint belongs to another enrolment, which we can't prove is
    // ours. 410: the push service has retired it and the browser doesn't know.
    // Both ways the answer is a new endpoint, not the old row.
    sub = await renew(sub);
    res = await save(sub);
  }
  await requireSuccess(res);
  remember("saved", sub.endpoint);
  lastSaved = Date.now();
  return sub.endpoint;
}

// ── Self-repair ──────────────────────────────────────────────────────────────

export type AlertHealth =
  | "on"      // subscribed, and the server has it
  | "off"     // never enabled, or turned off on purpose
  | "blocked" // permission refused
  | "broken"; // should be on, and couldn't be repaired

const RESAVE_MS = 60 * 60_000;
const RETRY_MS = 30_000;
let lastSaved = 0;
let lastTried = 0;

/**
 * Put a device whose alerts should be on back in working order, silently. Runs
 * on open and on every return to the foreground: the local check is free, and
 * the server is only asked when something changed, hourly, or after a failure.
 * Never prompts and never throws.
 */
export async function repairAlerts({ force = false } = {}): Promise<AlertHealth> {
  if (!pushSupported()) return "off";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  // No record but permission granted: only our own button ever asks, and there
  // used to be no way to turn alerts off, so this device had them on.
  const wanted = () => recall("intent") !== "off";
  try {
    if (!wanted()) {
      // Left over from an "off" that failed part-way.
      void inTurn(async () => { if (!wanted()) await (await currentSubscription())?.unsubscribe(); }).catch(() => {});
      return "off";
    }
    const sub = await currentSubscription();
    const healthy = !!sub && sub.endpoint === recall("saved") && !signedForAnotherKey(sub);
    if (healthy && !force && Date.now() - lastSaved < RESAVE_MS) return "on";
    if (!force && Date.now() - lastTried < RETRY_MS) return healthy ? "on" : "broken";
    lastTried = Date.now();
    return await inTurn(async () => {
      if (!wanted()) return "off";
      await subscribeDevice();
      remember("intent", "on");
      return "on";
    });
  } catch (err) {
    console.warn("[push] repair failed:", err);
    if (!wanted()) return "off";
    // Offline with a subscription the server already has is still "on".
    const sub = await currentSubscription().catch(() => null);
    return sub && sub.endpoint === recall("saved") && !signedForAnotherKey(sub) ? "on" : "broken";
  }
}

// ── Turning off ──────────────────────────────────────────────────────────────

/** Remove the subscription both ends. Either one alone is enough to stop alerts. */
async function dropSubscription(): Promise<boolean> {
  const sub = await currentSubscription().catch(() => null);
  const endpoint = sub?.endpoint ?? recall("saved");
  if (!endpoint) return true;
  const [server, browser] = await Promise.all([
    authenticatedFetch("/api/push/subscribe", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint }),
      signal: AbortSignal.timeout(5_000),
    }).then((r) => r.ok || r.status === 404, () => false),
    sub ? sub.unsubscribe().catch(() => false) : false,
  ]);
  if (server || browser) remember("saved", null);
  return server || browser;
}

/**
 * The settings dialog's "turn alerts off". Remembers the choice so self-repair
 * leaves it alone, and keeps the preferences for if they're turned back on.
 */
export async function turnOffAlerts(): Promise<void> {
  const before = recall("intent");
  remember("intent", "off");
  const off = await within(20_000, inTurn(dropSubscription), "timeout").catch(() => false);
  if (off) return;
  remember("intent", before);
  throw new Error("Couldn't turn alerts off. Check your connection and try again.");
}

/**
 * Sign-out: stop alerts and forget this owner's settings. Best effort and never
 * throws or hangs. Call it while the session is still valid.
 */
export async function disableAlerts(): Promise<void> {
  try {
    remember("intent", "off");
    remember("prefs", null);
    if (pushSupported()) await within(8_000, inTurn(dropSubscription), "timeout");
  } catch {
    /* sign-out carries on; the server drops a revoked device's alerts anyway */
  }
}

// ── Settings and health ──────────────────────────────────────────────────────

export interface AlertDelivery {
  id: number;
  kind: "new" | "update" | "broadcast" | "test";
  title: string;
  status: "pending" | "sent" | "failed" | "expired" | "suppressed";
  /** Why it failed. Outlives the subscription, which a 404/410 deletes. */
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface DeliveryStatus {
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  recent: AlertDelivery[];
}

export async function getDeliveryStatus(): Promise<DeliveryStatus> {
  const res = await authenticatedFetch("/api/push/status");
  await requireSuccess(res);
  const data = await res.json();
  if (!Array.isArray(data?.recent)) throw new Error("Invalid alert status response. Please retry.");
  return data;
}

export type TestResult =
  | { outcome: "shown" }     // this device displayed it
  | { outcome: "accepted" }  // the push service took it; we didn't see it land
  | { outcome: "failed" | "expired"; error: string | null }
  | { outcome: "waiting" };  // nothing has picked it up

/**
 * Send this device a test alert and watch what becomes of it. "Accepted by
 * Apple/Google" and "appeared on this phone" are reported as the different
 * things they are: the service worker says when it has really shown one.
 */
export async function sendTestAlert(
  { pollMs = 2000, waitMs = 60_000, graceMs = 8000, signal }: { pollMs?: number; waitMs?: number; graceMs?: number; signal?: AbortSignal } = {},
): Promise<TestResult> {
  const shown = new Set<string>();
  const onMessage = (e: MessageEvent) => { if (e.data?.type === "push-shown") shown.add(String(e.data.tag)); };
  navigator.serviceWorker.addEventListener("message", onMessage);
  try {
    const res = await authenticatedFetch("/api/push/test", { method: "POST" });
    await requireSuccess(res);
    const { id, tag } = await res.json();
    const started = Date.now();
    let acceptedAt = 0;
    while (Date.now() - started < waitMs && !signal?.aborted) {
      await new Promise((r) => setTimeout(r, pollMs));
      if (shown.has(tag)) return { outcome: "shown" };
      if (acceptedAt) {
        if (Date.now() - acceptedAt >= graceMs) return { outcome: "accepted" };
        continue;
      }
      // One failed poll is a flaky connection, not a verdict on the alert.
      const status = await getDeliveryStatus().catch(() => null);
      const row = status?.recent.find((r) => r.id === id);
      if (row?.status === "sent") acceptedAt = Date.now();
      else if (row?.status === "failed" || row?.status === "expired") {
        return { outcome: row.status, error: row.lastError ?? status!.lastError };
      }
    }
    return { outcome: acceptedAt ? "accepted" : "waiting" };
  } finally {
    navigator.serviceWorker.removeEventListener("message", onMessage);
  }
}

/** A stored send error, said the way the phone's owner would want it said. */
export function plainProblem(error: string | null): string {
  const e = error ?? "";
  if (/\b(404|410)\b|gone|unsubscribed|expired/i.test(e)) return "This device's alert registration had expired. Opening the app renews it.";
  if (/\b(401|403)\b|vapid|jwt/i.test(e)) return "The notification service didn't recognise us. Turn alerts off and on again; if it keeps happening, tell an admin.";
  if (/\b413\b|too large/i.test(e)) return "The alert was too long to send.";
  if (/\b429\b|rate/i.test(e)) return "The notification service was busy and asked us to slow down.";
  if (/\b5\d\d\b/.test(e)) return "The notification service (Apple, Google, Mozilla or Microsoft) was having problems.";
  if (/time|network|socket|ECONN|ENOTFOUND|EAI_AGAIN|fetch/i.test(e)) return "The notification service couldn't be reached.";
  return "The notification service refused the alert.";
}

export interface AlertStatus {
  prefs: AlertPrefs;
  /**
   * Whether this device has ever picked its areas. False means the "everything"
   * it's on is the back-compat default rather than a choice — true of every
   * device enrolled before the picker existed.
   */
  chosen: boolean;
}

/**
 * This device's area preferences. An unsubscribed device starts with defaults;
 * request failures throw so the UI cannot overwrite saved preferences blindly.
 */
export async function getAlertStatus(): Promise<AlertStatus> {
  const endpoint = await currentEndpoint();
  if (!endpoint) return { prefs: DEFAULT_PREFS, chosen: false };
  const res = await authenticatedFetch(`/api/push/prefs?endpoint=${encodeURIComponent(endpoint)}`);
  await requireSuccess(res);
  const data = await res.json();
  if (!data.prefs || typeof data.prefs.alertAll !== "boolean" ||
      !Array.isArray(data.prefs.lgas) || !Array.isArray(data.prefs.stations)) {
    throw new Error("Invalid notification settings response. Please retry.");
  }
  if (data.chosen) remember("prefs", JSON.stringify(data.prefs));
  return { prefs: data.prefs, chosen: !!data.chosen };
}

/**
 * Save this device's area preferences. Subscribes first if needed, so the user
 * can pick their areas and be enrolled in one go. Returns true on success.
 */
export async function saveAlertPrefs(prefs: AlertPrefs): Promise<boolean> {
  const endpoint = await ensureSubscribed();
  if (!endpoint) return false;
  const res = await authenticatedFetch("/api/push/prefs", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint, ...prefs }),
  });
  await requireSuccess(res);
  remember("prefs", JSON.stringify(prefs));
  return true;
}

/** Whether this device is following unit-added updates for the given incident. */
export async function isFollowing(incidentNo: string): Promise<boolean> {
  const endpoint = await currentEndpoint();
  if (!endpoint) return false;
  const qs = new URLSearchParams({ incidentNo, endpoint });
  const res = await authenticatedFetch(`/api/push/follow?${qs}`);
  await requireSuccess(res);
  const data = await res.json();
  return !!data.following;
}

/**
 * Follow unit-added updates for an incident. Enables device push first if
 * needed, so a tap straight from the modal works. Returns true on success.
 */
export async function followIncident(incidentNo: string): Promise<boolean> {
  const endpoint = await ensureSubscribed();
  if (!endpoint) return false;
  const res = await authenticatedFetch("/api/push/follow", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ incidentNo, endpoint }),
  });
  await requireSuccess(res);
  return true;
}

/** Stop following updates for an incident on this device. */
export async function unfollowIncident(incidentNo: string): Promise<boolean> {
  const endpoint = await currentEndpoint();
  if (!endpoint) return true; // nothing subscribed → already not following
  const res = await authenticatedFetch("/api/push/follow", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ incidentNo, endpoint }),
  });
  await requireSuccess(res);
  return true;
}
