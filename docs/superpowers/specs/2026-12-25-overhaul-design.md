# Overhaul: design and interface contract

Approved 25 Dec 2026. Agents build in parallel against this file. If it is wrong,
say so in your report; do not quietly diverge.

## Root cause being fixed
Narrowed devices missed 65 of 189 matching jobs in 6 days. pager-feed.net often
lands first with no LGA; the job matched nobody, was stamped `pushed_at`, and the
full page (same second) was then "already known" and went to followers only.

## Rules for every agent
- Work only in your own worktree and only in files you own. Need another file
  changed? Put it in your report.
- NEVER touch /root/pager-board (the live feeder runs from it), pm2, cron, the
  production database, or .env files. No push, no deploy, no real notifications.
- This host runs PRODUCTION services (trunk-server + mongod, and the feeder). Every
  node, tsc, test or npm command goes through `/root/pb-swarm/heavy`: one at a time,
  550 MB hard cap, refuses to start when memory is short. Browsers and Next builds
  are banned here. Never bypass it; report what you could not verify.
- node_modules is hardlinked between worktrees: do NOT npm install or edit it
  (the platform agent has a real copy and is the exception).
- Test first for behaviour. SQL runs for real via `test/pglite.ts`. The migration
  is frozen; report problems with it.
- Match the codebase: strict TS, explanatory comments where the why is not
  obvious, no new runtime dependencies without need.
- Styles: globals.css belongs to the UI agent (wave 2). Others put new styles in
  the CSS file named below, using the existing custom properties. Minimum 12px
  text, 44px touch targets, visible focus, reduced motion respected.
- Commit to your branch. End messages with
  `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Ownership, wave 1
| agent | owns |
|---|---|
| push | feeder/push*.ts, feeder/broadcast.test.ts, push parts of feeder/poster.ts, scripts/alerts.ts, scripts/fire-ratings.ts |
| client | lib/push-client.ts, lib/push-auth.ts, lib/push-columns.ts, lib/alert-prefs.ts, components/EnableAlerts.tsx, components/AlertPrefs.tsx, app/api/push/**, public/sw.js, components/alerts.css |
| access | lib/access*.ts, lib/session-client.ts, app/api/{enroll,session,admin}/**, app/admin/**, components/AccessGate.tsx, components/admin/**, scripts/access.ts, docs/access.md, auth parts of app/api/incidents/route.ts |
| board | components/PagerBoard.tsx, components/board/**, lib/entries.ts, lib/store.ts, lib/query*.ts, GET in app/api/incidents/route.ts, components/board/board.css |
| map | components/LiveMap.tsx, components/map/**, components/IncidentMap.tsx |
| platform | package.json, lockfile, next.config.mjs, tsconfig, scripts/lint.mjs, .github/**, playwright.config.ts, e2e/** |
| health | feeder/health*.ts, feeder/index.ts, feeder/sources/**, lib/health*.ts, app/api/health/**, components/admin/HealthPanel.tsx, non-push parts of feeder/poster.ts |

Wave 2: ui (globals.css, manifest, icons, layout, offline, topbar, RawFeed),
then independent review.

## Schema
supabase/migrations/202612250001_overhaul.sql. Applied to production BEFORE the
deploy by the owner, so old code must survive it and new code may rely on it.

## Contracts

### Push delivery (push writes, client/health read)
- dedupe_key: `new:<group_key>`, `update:<group_key>:<sorted new row ids>`,
  `broadcast:<tag>:<issue>`, `test:<uuid>`. group_key = incident number, else row id.
- Payload: `{ title, body, url, tag }`. url is `/?incident=<no>` style (BOARD_URL prefixed).
- Every upsert re-evaluates the WHOLE job (all its stored rows' keys) whatever
  pushed_at says: any wanting device without a `new:` delivery gets one, if the
  job's page is under PUSH_MAX_AGE_MIN. Followers alerted earlier get `update:`.
  No device gets both for one batch.
- Sending: claim_push_deliveries; TTL = seconds to expires_at (new/update 30 min
  from page time, test 5 min, broadcast 6 h); urgency high for new/update/test,
  normal for broadcast; a Topic (<=32 base64url chars, hashed from tag).
  429/5xx/network → stay pending with backoff, honouring Retry-After; 404/410 →
  delete the subscription; other 4xx → failed. Send result also stamps
  push_subscriptions.last_success_at / last_failure_at / last_error.
- Quiet hours suppress new/update (status suppressed), not test. Default off.
- Feeder startup calls seed_push_deliveries(); a timer drains the queue every few
  seconds and re-runs incidents under 30 min old with pushed_at null.
- A test push is only a row: the API inserts kind `test`; the feeder sends it.

### Push HTTP (client owns)
- `POST /api/push/subscribe` saves, then calls adopt_push_endpoint.
- `DELETE /api/push/subscribe` `{endpoint}` → alerts off.
- `GET/PUT /api/push/prefs` gain `quietStart`, `quietEnd` (minutes or null).
- `POST /api/push/test` → `{ id }`, rate limited 5/10 min per device.
- `GET /api/push/status` → `{ lastSuccessAt, lastFailureAt, lastError, recent: [{ id, kind, title, status, createdAt, sentAt }] }` (own device, newest 10).
- lib/push-client.ts exports `disableAlerts(): Promise<void>`, which never throws
  (best effort). access calls it on sign-out AFTER the session has ended (which
  removes the server side), so a sign-out that fails changes nothing.
- Tap: the service worker messages `{type:"open-incident", incidentNo}` only to a
  client at path `/`; otherwise navigates one to the deep link; else opens it.

### Session (access owns)
- Device token lives in cookie `bh_device`: HttpOnly, Secure (off for http
  localhost), SameSite=Strict, Path=/, 400 days. DB holds sha256 hex `token_hash`.
- `POST /api/enroll {code,userAgent}` → 201 sets cookie, no token in the body.
- `POST /api/session` reads the cookie, or a legacy `{token}` from localStorage
  `belterhub.invite`, which it upgrades to the cookie; the client then deletes the
  stored copy. A row with no token_hash is matched on plaintext and backfilled.
  → `{ accessToken, label, isAdmin }`.
- `DELETE /api/session` revokes this device, frees its slot, clears the cookie.
- lib/session-client.ts keeps `authenticatedFetch`, `setAccessToken`, and adds
  `useSessionInfo(): { label: string; isAdmin: boolean }`.
- `requireAdmin(req): Promise<string | NextResponse>` in lib/access.ts reads
  is_admin from the database on every call. Never trust a client or a JWT claim.

### Admin (access owns; page `/admin`)
`member_devices.is_admin` is set by hand in the database only. No API or UI may
grant it. Non-admins get 403 and never see the link.
- `GET /api/admin/members` → members with code, maxDevices, revokedAt, devices[]
  (id, userAgent, claimedAt, lastSeenAt, revokedAt, isAdmin, alerts on/off).
- `POST /api/admin/members {label,maxDevices?}` → code + link.
- `PATCH /api/admin/members/:id {label?,maxDevices?,revoked?,newCode?:true}`.
- `DELETE /api/admin/members/:id` permanent. `DELETE /api/admin/devices/:id` revokes.
- An admin cannot delete/revoke their own member or current device (409).
- Never return token_hash or device_token.

### Ingest
`INGEST_API_KEY`, when set, is the only key accepted by POST /api/incidents. Unset
→ service-role key as today. DELETE stays service-role.

### Board search
A term matching any row returns and shows the WHOLE job, every unit. The server
fetches sibling rows of matching incident numbers; the client filters by job, not
row. The matching unit's badge is highlighted.
- `GET /api/incidents?incidentNo=<no>` → every row of one job, so a notification
  tap opens jobs that are not on the loaded page.

### Health (health owns)
- feeder/health.ts: `recordOk(source)`, `recordMessage(source, n)`,
  `recordError(source, err)`; buffered, flushed every 30 s, never throws.
- `GET /api/health` (admin) → `{ feeder:{upAt,stale}, sources:[…], push:{ sent24h, failed24h, pending, oldestPendingSeconds, medianLatencySeconds } }`.
- Default export of components/admin/HealthPanel.tsx takes no props; access renders it.
