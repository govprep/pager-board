import test from "node:test";
import assert from "node:assert/strict";
import { BASELINE_POLICY, contentSecurityPolicy, securityHeaders, supabaseSources } from "../security-headers.mjs";

function directive(policy: string, name: string): string[] {
  const found = policy.split("; ").find((part) => part.startsWith(`${name} `));
  assert.ok(found, `missing ${name}`);
  return found.split(" ").slice(1);
}

test("the policy names this project's own Supabase origin, over HTTPS and WSS", () => {
  const connect = directive(contentSecurityPolicy({ supabaseUrl: "https://abc.supabase.co" }), "connect-src");
  assert.ok(connect.includes("https://abc.supabase.co"));
  assert.ok(connect.includes("wss://abc.supabase.co"));
  assert.ok(!connect.includes("https://*.supabase.co"));
});

test("a missing or malformed Supabase URL cannot produce a policy that kills the live feed", () => {
  for (const url of [undefined, "", "not a url", "ftp://abc.supabase.co"]) {
    assert.deepEqual(supabaseSources(url), ["https://*.supabase.co", "wss://*.supabase.co"]);
  }
});

test("eval and socket wildcards are for the dev server only", () => {
  const live = contentSecurityPolicy({ supabaseUrl: "https://abc.supabase.co" });
  assert.ok(!directive(live, "script-src").includes("'unsafe-eval'"));
  assert.ok(!directive(live, "connect-src").includes("ws:"));
  assert.ok(directive(contentSecurityPolicy({ dev: true }), "script-src").includes("'unsafe-eval'"));
});

test("scripts load from this origin only, and nothing may frame the app", () => {
  const policy = contentSecurityPolicy({});
  assert.ok(!directive(policy, "script-src").some((source) => source.includes("//") || source === "blob:"));
  assert.deepEqual(directive(policy, "frame-ancestors"), ["'none'"]);
});

test("HSTS commits neither the parent domain's other hosts nor the preload list", () => {
  const hsts = securityHeaders().find((header) => header.key === "Strict-Transport-Security");
  assert.match(hsts?.value ?? "", /^max-age=\d+$/);
});

test("the full policy only reports until it is switched on, then is enforced alone", () => {
  const byKey = (enforce: boolean) => new Map(
    securityHeaders({ supabaseUrl: "https://abc.supabase.co", enforce }).map(({ key, value }) => [key, value]));

  const reporting = byKey(false);
  assert.equal(reporting.get("Content-Security-Policy"), BASELINE_POLICY);
  assert.match(reporting.get("Content-Security-Policy-Report-Only") ?? "", /connect-src .*wss:\/\/abc\.supabase\.co/);
  // Nothing enforced by default may restrict what the board loads.
  assert.doesNotMatch(BASELINE_POLICY, /(default|script|style|img|connect|worker|font)-src/);

  const enforcing = byKey(true);
  assert.match(enforcing.get("Content-Security-Policy") ?? "", /script-src/);
  assert.ok(!enforcing.has("Content-Security-Policy-Report-Only"));
  // Switching over must not drop anything that was already enforced.
  for (const part of BASELINE_POLICY.split("; ")) {
    assert.ok(enforcing.get("Content-Security-Policy")?.split("; ").includes(part), part);
  }
});
