// Response headers for every route. Kept out of next.config.mjs so
// test/security-headers.test.ts can check the policy without booting Next.
//
// The full Content-Security-Policy ships as Report-Only: browsers log what it
// would have blocked and block nothing. A wrong guess in an enforced policy is
// a blank incident board, and only a browser can show the policy is right.
//
// To enforce it:
//   1. The `e2e` job in .github/workflows/ci.yml is green. It builds with
//      CSP_ENFORCE=1 and fails on any violation, with Mapbox stubbed.
//   2. On the deployed site, open the board, a card's map (both styles), /map
//      (both basemaps, weather on) and the alerts panel, with devtools open. No
//      "Report Only" lines should appear. This covers the real Mapbox.
//   3. Set CSP_ENFORCE=1 in the hosting environment and redeploy. Headers are
//      fixed at build time, so the variable does nothing until then. Unset it
//      and redeploy to go back.

/**
 * The browser talks to the project directly for Realtime, so both schemes of
 * that one origin have to be allowed. Without a usable URL (a build with no
 * env) fall back to any Supabase project rather than shipping a policy that
 * silently kills the live feed.
 *
 * @param {string | undefined} url
 * @returns {string[]}
 */
export function supabaseSources(url) {
  try {
    const { protocol, host } = new URL(url ?? "");
    if (protocol === "https:") return [`https://${host}`, `wss://${host}`];
    if (protocol === "http:") return [`http://${host}`, `ws://${host}`];
  } catch {
    // Unset or malformed: use the fallback.
  }
  return ["https://*.supabase.co", "wss://*.supabase.co"];
}

/**
 * @param {{ supabaseUrl?: string, dev?: boolean }} options
 * @returns {string}
 */
export function contentSecurityPolicy({ supabaseUrl, dev = false } = {}) {
  /** @type {Record<string, string[]>} */
  const directives = {
    "default-src": ["'self'"],
    // 'unsafe-inline' is a deliberate concession. Next streams its bootstrap and
    // page data as inline scripts; the alternatives are a per-request nonce
    // (a proxy on every navigation, and any prerendered page, an offline page
    // included, stops hydrating) or an experimental React channel. What this
    // still buys: no script from any other host, no eval, and connect-src
    // limits where an injected script could send data with fetch. The app has
    // no dangerouslySetInnerHTML, so React escaping is the first line here.
    //
    // 'wasm-unsafe-eval' permits compiling WebAssembly only, not eval():
    // Mapbox GL fetches small modules for right-to-left labels and 3D models,
    // and a map error is what makes LiveMap give up on the whole map.
    "script-src": ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", ...(dev ? ["'unsafe-eval'"] : [])],
    // React style attributes, and the inline styles Mapbox sets on its controls.
    "style-src": ["'self'", "'unsafe-inline'"],
    // data: is the control icons in mapbox-gl.css; blob: is decoded map tiles.
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'"],
    "connect-src": [
      "'self'",
      ...supabaseSources(supabaseUrl),
      // Styles, tiles, fonts, sprites and geocoding (lib/geocode.ts); the tile
      // hosts some sources still name; and Mapbox's usage events.
      "https://api.mapbox.com",
      "https://*.tiles.mapbox.com",
      "https://events.mapbox.com",
      // Hot reload.
      ...(dev ? ["ws:"] : []),
    ],
    // 'self' is /sw.js; Mapbox GL starts its tile workers from a blob. Safari
    // before 15.5 has no worker-src and reads child-src instead.
    "worker-src": ["'self'", "blob:"],
    "child-src": ["'self'", "blob:"],
    "manifest-src": ["'self'"],
    "frame-src": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  return Object.entries(directives).map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}

/**
 * Enforced whatever else is decided. The app has no frames, plugins, <base> or
 * forms that post anywhere (the sign-in form is handled in script), so these
 * can't break a screen. frame-ancestors also has no effect in a Report-Only
 * header, and says what X-Frame-Options below already did.
 */
export const BASELINE_POLICY =
  "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/**
 * @param {{ supabaseUrl?: string, dev?: boolean, enforce?: boolean }} options
 * @returns {{ key: string, value: string }[]}
 */
export function securityHeaders({ enforce = false, ...options } = {}) {
  const policy = contentSecurityPolicy(options);
  return [
    ...(enforce
      ? [{ key: "Content-Security-Policy", value: policy }]
      : [
          { key: "Content-Security-Policy", value: BASELINE_POLICY },
          // Browsers warn about frame-ancestors in a Report-Only policy.
          { key: "Content-Security-Policy-Report-Only", value: policy.replace("; frame-ancestors 'none'", "") },
        ]),
    // This host only: whether its sibling subdomains all speak HTTPS isn't this
    // app's call, and preload is close to irreversible.
    { key: "Strict-Transport-Security", value: "max-age=31536000" },
    // Nothing here uses these. Notifications aren't governed by this header.
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), midi=(), display-capture=(), browsing-topics=()",
    },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "no-referrer" },
    { key: "X-Frame-Options", value: "DENY" },
  ];
}
