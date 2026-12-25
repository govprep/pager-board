// BelterHub service worker. Registered by lib/push-client.ts. Kept
// dependency-free so it can be served as a plain static file from /sw.js (root
// scope, required for push).
//
// Sections: 1 lifecycle · 2 push · 3 notification tap · 4 subscription renewal ·
// 5 opening offline. Each owns its own listeners and shares only `appWindows`.

// ── 1. Lifecycle ─────────────────────────────────────────────────────────────

// Activate immediately on update instead of waiting for all tabs to close.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

/** Every open window of the app, including ones this worker doesn't control yet. */
async function appWindows() {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return all.filter((c) => c.frameType !== "nested");
}

// ── 2. Push ──────────────────────────────────────────────────────────────────

// The feeder sends a JSON payload: { title, body, url, tag }.
function readPayload(event) {
  if (!event.data) return {};
  try {
    return event.data.json() || {};
  } catch {
    return { body: event.data.text() };
  }
}

self.addEventListener("push", (event) => {
  const data = readPayload(event);
  const options = {
    body: data.body || "",
    data: { url: data.url || "/" },
    icon: "/icon-192.png",
    // Android shows only the shape of this, in one colour.
    badge: "/badge-96.png",
  };
  if (data.tag) {
    // Same tag collapses repeat pages of one incident. renotify without a tag is
    // a TypeError, and a push that shows nothing costs us the subscription.
    options.tag = data.tag;
    options.renotify = true;
  }
  event.waitUntil(
    self.registration
      .showNotification(data.title || "🚨 Incident", options)
      .then(async () => {
        // A test alert sent from an open dialog listens for this: "the push
        // service accepted it" and "it reached this phone" are different claims.
        for (const client of await appWindows()) {
          client.postMessage({ type: "push-shown", tag: data.tag || "" });
        }
      }),
  );
});

// ── 3. Notification tap ──────────────────────────────────────────────────────

const REPLY_WAIT_MS = 1500;

/**
 * Ask a window to open a job's card. Resolves true only if a mounted board says
 * it has it (components/EnableAlerts.tsx replies with the page it is really on).
 *
 * The reply matters twice over. Client.url is the URL the window was *created*
 * at in Safari, so an installed app that opened at / and moved to /map still
 * looks like the board. And a board that is still loading or signed out has
 * nobody listening. Either way the message would vanish and the tap do nothing.
 */
function askBoardToOpen(client, incidentNo) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (ok) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), REPLY_WAIT_MS);
    channel.port1.onmessage = (e) => finish(!!e.data && e.data.path === "/");
    client.postMessage({ type: "open-incident", incidentNo }, [channel.port2]);
  });
}

// Focus is a courtesy: browsers may refuse it, and the job must still open.
async function tryFocus(client) {
  try {
    await client.focus();
    return true;
  } catch {
    return false;
  }
}

async function openFromTap(rawUrl) {
  // The feeder prefixes BOARD_URL, which can be another hostname for this same
  // app. Stay on the origin the user is enrolled on.
  let url;
  try {
    url = new URL(rawUrl, self.location.origin);
  } catch {
    url = new URL("/", self.location.origin);
  }
  const target = self.location.origin + url.pathname + url.search;
  const incidentNo = url.searchParams.get("incident") || "";

  // matchAll lists the most recently focused first; keep that order otherwise.
  const windows = await appWindows();
  windows.sort((a, b) => Number(!!b.focused) - Number(!!a.focused));

  if (!incidentNo && url.pathname === "/") {
    // Nothing specific to show (daily summary, test), so don't disturb the page.
    for (const client of windows) if (await tryFocus(client)) return;
    return self.clients.openWindow(target);
  }

  const board = windows.find((c) => new URL(c.url).pathname === "/");
  if (board && incidentNo) {
    await tryFocus(board);
    if (await askBoardToOpen(board, incidentNo)) return;
  }
  // The one already brought forward goes first, so a second window isn't moved.
  for (const client of board ? [board, ...windows.filter((c) => c !== board)] : windows) {
    try {
      // Rejects for a window this worker doesn't control.
      const moved = await client.navigate(target);
      await tryFocus(moved || client);
      return;
    } catch {
      /* try the next window, then a new one */
    }
  }
  return self.clients.openWindow(target);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openFromTap((event.notification.data && event.notification.data.url) || "/"));
});

// ── 4. Subscription renewal ──────────────────────────────────────────────────

/**
 * The browser replaced or dropped our subscription. There's no access token in
 * here, but the device cookie goes with same-origin requests, so a session can
 * be started the same way a page would. `renew` makes the server refuse unless
 * this device still has alerts on, so this can never undo "turn alerts off".
 */
async function renewSubscription(event) {
  const old = event.oldSubscription;
  const key = old && old.options && old.options.applicationServerKey;
  let sub = event.newSubscription || (await self.registration.pushManager.getSubscription());
  if (!sub && !key) return; // Firefox may not say which key; the page knows it.

  const post = (path, body, headers) => fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const session = await post("/api/session", {});
  if (!session.ok) return;
  const { accessToken } = await session.json();
  if (!accessToken) return;
  sub = sub || (await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  await post("/api/push/subscribe", { ...sub.toJSON(), renew: true }, { Authorization: `Bearer ${accessToken}` });
}

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    renewSubscription(event)
      // Offline, or not on the cookie yet: the next time the app opens it
      // notices and repairs itself (repairAlerts in lib/push-client.ts).
      .catch(() => {})
      .then(async () => {
        for (const client of await appWindows()) client.postMessage({ type: "push-subscription-changed" });
      }),
  );
});

// ── 5. Opening offline ───────────────────────────────────────────────────────
//
// Keeps one copy of the board's empty page and the files it needs, so the app
// opens without a connection. That page holds no incidents: the last board is
// kept by the page itself (components/board/saved-board.ts), which can clear it
// on sign-out. Nothing under /api is ever answered or stored here.
//
// The network always goes first, so a new deploy is on screen the next time the
// app opens with a connection. The kept copy is swapped whole, once every file
// of the new one is in, and the old one's files are then dropped. Change the
// version below if what is kept, or how, changes.

const OFFLINE_PREFIX = "belterhub-offline-";
const OFFLINE_CACHE = `${OFFLINE_PREFIX}v1`;
const SHELL = "/";
const SHELL_EXTRAS = ["/logo.jpg"];
// Long enough for a poor mobile connection, short enough to not look broken.
const SLOW_MS = 4000;

const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Can this response be kept as the board's page? Not a redirect, not an error. */
function isShell(response) {
  return response.ok && !response.redirected && /^text\/html/i.test(response.headers.get("content-type") || "");
}

let keeping = Promise.resolve();
/** One at a time, or two deploys' files could be tidied from under each other. */
function keepShell(response) {
  keeping = keeping.then(() => swapShell(response)).catch(() => {
    /* A file didn't arrive, or storage is full: the copy already kept stands. */
  });
  return keeping;
}

async function swapShell(response) {
  const html = await response.text();
  // Every script and stylesheet the page names, whether in a tag or in the data
  // Next writes into it (where quotes are escaped, hence the backslash).
  const named = html.match(/\/_next\/static\/[^"'\\\s<>)]+/g) || [];
  const files = [...new Set([...named.map((url) => url.replace(/&amp;/g, "&")), ...SHELL_EXTRAS])];
  const cache = await self.caches.open(OFFLINE_CACHE);
  await Promise.all(files.map(async (url) => {
    if (await cache.match(url)) return;
    const file = await fetch(url);
    if (!file.ok) throw new Error(`${url}: ${file.status}`);
    await cache.put(url, file);
  }));
  // With the headers it came with (the security policy above all), less the ones
  // that describe how it was sent.
  const headers = new Headers(response.headers);
  for (const name of ["content-encoding", "content-length", "vary"]) headers.delete(name);
  await cache.put(SHELL, new Response(html, { headers }));
  const wanted = new Set([SHELL, ...files].map((url) => new URL(url, self.location.origin).href));
  for (const request of await cache.keys()) if (!wanted.has(request.url)) await cache.delete(request);
}

async function kept(url) {
  try {
    return await (await self.caches.open(OFFLINE_CACHE)).match(url);
  } catch {
    return undefined; // storage blocked
  }
}

/** The network's answer if it's usable, else the kept copy, which also covers a slow one. */
async function networkFirst(network, url, usable) {
  const answer = network.then((response) => (usable(response) ? response : null), () => null);
  const first = await Promise.race([answer, after(SLOW_MS)]);
  // Not `first || network`: a slow answer is still worth waiting for when
  // there is nothing else to give.
  return first || (await kept(url)) || network;
}

async function openPage(event, url) {
  const network = fetch(event.request);
  if (url.pathname !== SHELL) {
    try {
      return await network;
    } catch (error) {
      // No other page is kept. The board can at least show what was last known.
      if (await kept(SHELL)) return Response.redirect(new URL(SHELL, self.location.origin).href, 302);
      throw error;
    }
  }
  // Only the bare address is kept. Next writes the query into the page, and that
  // can be an invite code.
  if (!url.search) {
    event.waitUntil(network.then((response) => (isShell(response) ? keepShell(response.clone()) : undefined), () => {}));
  }
  // Anything short of a server fault is the server's to say: a redirect, or a
  // check it wants the visitor to pass.
  return networkFirst(network, SHELL, (response) => response.status < 500);
}

self.addEventListener("install", (event) => {
  // Bounded: alerts wait for this worker, and they matter more than this does.
  const shell = fetch(SHELL, { cache: "no-store" }).then((response) => (isShell(response) ? keepShell(response) : undefined));
  event.waitUntil(Promise.race([shell, after(SLOW_MS)]).catch(() => {}));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await self.caches.keys()) {
      if (name.startsWith(OFFLINE_PREFIX) && name !== OFFLINE_CACHE) await self.caches.delete(name);
    }
  })().catch(() => {}));
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  // Not answering leaves a request exactly as if there were no worker.
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (request.mode === "navigate") {
    event.respondWith(openPage(event, url));
  } else if (url.pathname.startsWith("/_next/static/") || SHELL_EXTRAS.includes(url.pathname)) {
    event.respondWith(networkFirst(fetch(request), url.pathname + url.search, (response) => response.ok));
  }
});
