// The browser's half of the device session, kept free of React so every branch
// can be tested. AccessGate drives it.
//
// The device's credential is an HttpOnly cookie, so nothing here can see it: the
// only way to know whether it's there is to ask /api/session. Devices enrolled
// before the cookie existed still have a token in localStorage. That copy is
// their only way in until the cookie is proven, so exactly two things delete it:
// a session the server granted on the cookie alone, and a completed sign-out.

const STORAGE_KEY = "belterhub.invite";
const CHANNEL = "belterhub.session";
// disableAlerts() gives up by itself after 8 s. This is only a backstop for that,
// so it has to be longer, or the session would go while it was still at work.
const DISABLE_ALERTS_TIMEOUT_MS = 10_000;

export type SessionResult =
  | { status: "ok"; accessToken: string; label: string; isAdmin: boolean; storedToken: string | null }
  | { status: "none" }        // not enrolled: ask for a code
  | { status: "revoked" }     // enrolled, but turned off
  | { status: "unavailable" }; // offline or a server fault: says nothing about access

export function readStoredToken(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null; // storage blocked
  }
}

function forgetStoredToken(token: string | null) {
  try {
    // Only the copy we know about; never one another tab has since written.
    if (token && localStorage.getItem(STORAGE_KEY) === token) localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage blocked: nothing was kept there either.
  }
}

function callSession(method: "POST" | "DELETE", token: string | null, signal?: AbortSignal) {
  return fetch("/api/session", {
    method,
    signal,
    credentials: "same-origin",
    cache: "no-store",
    ...(token ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) } : {}),
  });
}

export async function startSession(signal?: AbortSignal): Promise<SessionResult> {
  const storedToken = readStoredToken();
  try {
    const res = await callSession("POST", storedToken, signal);
    if (res.status === 401) return { status: "none" };
    if (res.status === 403) return { status: "revoked" };
    if (!res.ok) return { status: "unavailable" };
    const data = await res.json();
    if (typeof data?.accessToken !== "string" || !data.accessToken) return { status: "unavailable" };
    return {
      status: "ok",
      accessToken: data.accessToken,
      label: typeof data.label === "string" ? data.label : "",
      isAdmin: data.isAdmin === true,
      storedToken,
    };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * Finish moving a device onto the cookie: ask for a session with the cookie and
 * nothing else, and drop the stored token only if that is granted. A browser that
 * refuses cookies fails this every time and simply keeps using its stored token,
 * as does one that was offline or met a server error at the wrong moment.
 */
export async function finishUpgrade(storedToken: string | null): Promise<boolean> {
  if (!storedToken) return true;
  try {
    const res = await callSession("POST", null);
    const data = res.ok ? await res.json() : null;
    if (typeof data?.accessToken !== "string" || !data.accessToken) return false;
    forgetStoredToken(storedToken);
    return true;
  } catch {
    return false;
  }
}

/** Enrol this browser. Null on success, otherwise what to tell the person. */
export async function enrol(code: string): Promise<string | null> {
  // Checked first: enrolling would use up one of the code's devices and then
  // leave this browser unable to hold on to what it was given.
  if (navigator.cookieEnabled === false) return COOKIES_BLOCKED;
  try {
    const res = await fetch("/api/enroll", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, userAgent: navigator.userAgent }),
    });
    if (res.ok) return null;
    const data = await res.json().catch(() => null);
    return typeof data?.error === "string" ? data.error : "Couldn't enrol with that code.";
  } catch {
    return "Network error — please try again.";
  }
}
export const COOKIES_BLOCKED = "This browser is blocking cookies, which BelterHub needs to remember this device. Allow them, then try again.";

/**
 * Sign this device out: alerts off while we may still ask for that, then the
 * session, then what's stored here. False means the server didn't confirm it. The
 * cookie can't be removed from here, so claiming success would leave a device
 * that quietly signs itself back in on the next visit.
 */
export async function signOutDevice(disableAlerts: () => Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      disableAlerts(),
      // A push service that never answers mustn't hold up signing out. The feeder
      // doesn't send to a revoked device in any case.
      new Promise<void>((resolve) => { timer = setTimeout(resolve, DISABLE_ALERTS_TIMEOUT_MS); }),
    ]);
  } catch {
    // Best effort, as above.
  } finally {
    clearTimeout(timer);
  }
  const storedToken = readStoredToken();
  try {
    const res = await callSession("DELETE", storedToken);
    if (!res.ok) return false;
    forgetStoredToken(storedToken);
    return true;
  } catch {
    return false;
  }
}

export type SessionEvent = "signed-in" | "signed-out";

/** Tell this browser's other tabs, which can't see a cookie change. */
export function openSessionChannel(onEvent: (event: SessionEvent) => void) {
  // Missing on older iOS. Those tabs catch up the next time they're looked at.
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
  if (channel) {
    channel.onmessage = ({ data }) => {
      if (data === "signed-in" || data === "signed-out") onEvent(data);
    };
  }
  return {
    announce: (event: SessionEvent) => channel?.postMessage(event),
    close: () => channel?.close(),
  };
}
