// The browser's half of the device session, kept free of React so every branch
// can be tested. AccessGate drives it.
//
// The device's credential is an HttpOnly cookie, so nothing here can see it: the
// only way to know whether it's there is to ask /api/session. Devices enrolled
// before the cookie existed still have a token in localStorage. This release only
// reads it, even once the cookie works: tabs still running the previous version,
// and that version itself if the site is rolled back, know no other way in. Two
// things delete it, because it is then of no use to anyone: a new enrolment and
// a completed sign-out. A later release should delete it on sight of a session
// granted on the cookie alone.

const STORAGE_KEY = "belterhub.invite";
const CHANNEL = "belterhub.session";
// disableAlerts() gives up by itself after 8 s; this is only a backstop for that.
const DISABLE_ALERTS_TIMEOUT_MS = 10_000;
// A connection that died while the phone slept can leave a request pending for
// minutes, with the board waiting behind it.
const REQUEST_TIMEOUT_MS = 15_000;

export type SessionResult =
  | { status: "ok"; accessToken: string; label: string; isAdmin: boolean }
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

/** Run a request, reading its body included, for no longer than the time limit. */
async function limited<T>(run: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal): Promise<T> {
  // AbortSignal.any would do this, but needs a newer iOS than alerts do.
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS);
  if (outer?.aborted) abort();
  outer?.addEventListener("abort", abort);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", abort);
  }
}

function callSession(method: "POST" | "DELETE", token: string | null, signal: AbortSignal) {
  return fetch("/api/session", {
    method,
    signal,
    credentials: "same-origin",
    cache: "no-store",
    ...(token ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) } : {}),
  });
}

export async function startSession(signal?: AbortSignal): Promise<SessionResult> {
  try {
    return await limited(async (signal): Promise<SessionResult> => {
      const res = await callSession("POST", readStoredToken(), signal);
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
      };
    }, signal);
  } catch {
    return { status: "unavailable" };
  }
}

/** Enrol this browser. Null on success, otherwise what to tell the person. */
export async function enrol(code: string): Promise<string | null> {
  // Checked first: enrolling would use up one of the code's devices and then
  // leave this browser unable to hold on to what it was given.
  if (navigator.cookieEnabled === false) return COOKIES_BLOCKED;
  const replaced = readStoredToken();
  try {
    return await limited(async (signal) => {
      const res = await fetch("/api/enroll", {
        method: "POST",
        signal,
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, userAgent: navigator.userAgent }),
      });
      if (res.ok) {
        // 200 means this browser was already enrolled, so its token isn't stale.
        // (Success also carries an `error`, for the previous version; ignore it.)
        if (res.status === 201) forgetStoredToken(replaced);
        return null;
      }
      const data = await res.json().catch(() => null);
      return typeof data?.error === "string" ? data.error : "Couldn't enrol with that code.";
    });
  } catch {
    return "Network error — please try again.";
  }
}
export const COOKIES_BLOCKED = "This browser is blocking cookies, which BelterHub needs to remember this device. Allow them, then try again.";

/**
 * Sign this device out: the session first, then what's kept in this browser,
 * alerts included. False means the server didn't confirm it, and then nothing
 * here has been touched, so the device is still signed in with its alerts and
 * areas as they were. (The cookie can't be removed from here, so claiming success
 * would leave a device that quietly signs itself back in on the next visit.)
 *
 * Alerts can wait their turn because ending the session removes them from the
 * server, and nothing is ever sent to a signed-out device.
 */
export async function signOutDevice(disableAlerts: () => Promise<void>): Promise<boolean> {
  const storedToken = readStoredToken();
  try {
    const res = await limited((signal) => callSession("DELETE", storedToken, signal));
    if (!res.ok) return false;
  } catch {
    return false;
  }
  forgetStoredToken(storedToken);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      disableAlerts(),
      // A push service that never answers mustn't hold up signing out.
      new Promise<void>((resolve) => { timer = setTimeout(resolve, DISABLE_ALERTS_TIMEOUT_MS); }),
    ]);
  } catch {
    // Best effort, as above.
  } finally {
    clearTimeout(timer);
  }
  return true;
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
