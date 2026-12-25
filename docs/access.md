# Board access — invite codes (a few devices each)

The board is members-only. Each person gets a short **access code** (and a link
that carries it). Entering the code enrols a device, which then never asks again
(its credential lives in a cookie in that browser). One code covers up to **3 devices** so a
person can enrol their Safari tab, their installed home-screen PWA, and a spare.

## Why a code, not just a link

An installed iOS PWA (Add to Home Screen) gets its **own storage jar**, separate
from the Safari tab — and push notifications only work in the installed PWA. You
can't deep-link a tap straight into an installed PWA, so the reliable flow on a
phone is: **add to home screen first, then open the app and type the code.** The
3-device allowance means using the code in both Safari and the PWA is fine.

## How it works

- `members` = one row per person: a short `code`, a `max_devices` cap (default 3),
  and `revoked_at`. Revoke the member to boot all their devices at once.
- `member_devices` = one row per enrolled device. Entering the code at
  `POST /api/enroll` mints that device its own random token (up to the cap). The
  browser holds it in the `bh_device` cookie; the database holds only its
  SHA-256 (`token_hash`).
- `POST /api/session` exchanges the cookie for a short-lived (1h) JWT signed with
  the Supabase legacy JWT secret, held in memory. That JWT gates
  `GET /api/incidents` and Supabase Realtime, so the `incidents` table stays
  locked to anon while enrolled devices stream live. Every API call also checks
  that the device and its member haven't been turned off.
- `/api/enroll` only accepts the code/link; `/api/session` only accepts a device
  token — a leaked code can't be replayed into a session.

The cookie is per-origin. Always use the canonical domain
`https://belter.cmssweb.com.au`.

### The cookie, and devices enrolled before it

`bh_device` is HttpOnly (page scripts can't read it), Secure (except on
`http://localhost`), SameSite=Strict, and lasts 400 days from its last renewal,
which happens about daily while the device is in use.

Devices enrolled before the cookie have their token in localStorage
(`belterhub.invite`). The next time one opens the board the server sets the cookie
from it, without anyone noticing. **This release leaves the stored copy where it
is**, for tabs still running the previous version and in case the site has to be
rolled back: neither can use the cookie. Only a new enrolment on that browser or a
completed sign-out deletes it. Until a later release removes it, those devices'
token can still be read by a script on the page, as it always could.

- **A tab still running the previous version** can't enrol: it expects the token in
  the reply. It shows "You're in. Reload this page." instead, and reloading is all
  it needs. Entering the code again there doesn't use another place on it, because
  the cookie already names a device on that person's code.
- **Rolling back**: devices enrolled before this release carry on, on their stored
  token (and `device_token`, the plaintext the previous version matches it with,
  stays in the table for now). Devices enrolled *by* this release have neither and
  need their code again. That uses another place on it, so be ready to raise limits
  or sign the unused devices out.
- **The later release** should delete the stored copy once a session has been
  granted on the cookie alone, then clear the `device_token` column. After that
  there is no rolling back past this release without everyone re-entering codes.

### Limits on trying codes

Per 10 minutes: 30 attempts per address (an IPv6 /64 counts as one) and 300 in
total, then a 429 asking the person to wait. Addresses come from Vercel's own
header, never `x-forwarded-for`, and are stored only as a keyed hash. Off Vercel
no header can be trusted, so only the total applies. If the limiter can't answer,
enrolment is refused (503): it shares a database with enrolment, so letting people
through would help almost nobody except someone guessing codes. Devices already
enrolled never touch the limiter.

### Signing out

"Sign out" asks first, then revokes the device (freeing its place on the code),
removes its alerts, clears the cookie and forgets the alert settings kept in that
browser. Getting back in needs the code. If the server can't be reached it says so,
and the device stays signed in with its alerts still on.

## One-time setup

1. **JWT secret** — `SUPABASE_JWT_SECRET` (Supabase → Settings → API → JWT Secret,
   the *legacy* secret) in `.env.local` **and** Vercel → Environment Variables
   (Production), then redeploy. Server-only; never `NEXT_PUBLIC_`.

2. **Schema** — run `supabase/schema.sql` (idempotent). The access portion,
   standalone (plain SQL, no `do $$` blocks):

   ```sql
   create table if not exists public.member_devices (
     id           uuid        primary key default gen_random_uuid(),
     member_id    uuid        not null references public.members(id) on delete cascade,
     device_token text        not null unique,
     user_agent   text,
     claimed_at   timestamptz not null default now(),
     last_seen_at timestamptz,
     revoked_at   timestamptz
   );
   alter table public.member_devices enable row level security;
   create index if not exists member_devices_member_id_idx on public.member_devices (member_id);

   alter table public.members add column if not exists code        text;
   alter table public.members add column if not exists max_devices int not null default 3;

   -- Move already-enrolled devices into member_devices.
   insert into public.member_devices (member_id, device_token, user_agent, claimed_at, last_seen_at)
   select id, coalesce(device_token, token), user_agent, coalesce(claimed_at, created_at), last_seen_at
   from public.members
   where coalesce(device_token, token) is not null
   on conflict (device_token) do nothing;

   -- Give every member a code if it lacks one.
   update public.members
     set code = upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))
   where code is null;

   create unique index if not exists members_code_key on public.members (lower(code));
   ```

   Apply this **before** the deploy that reads `member_devices`, or enrolled
   devices are locked out until it runs. The same goes for
   `supabase/migrations/202612250001_overhaul.sql`, which adds the token hash,
   the admin flag and the rate limiter.

3. **BOARD_URL** — canonical host in `.env.local`; drives link host + push
   click-throughs. **Restart the feeder** after changing it.

4. **INGEST_API_KEY** (optional) — once set, it is the only key
   `POST /api/incidents` accepts, so whatever sends pages needn't hold the service
   role key. Unset, the service role key works as before. Wiping the board
   (`DELETE`) always needs the service role key.

## Managing access from the app (`/admin`)

An admin device can add people and share their code, rename them, change their
device limit, issue a new code, turn access off and on, delete someone, and sign
out a single device. An admin can't delete or turn off themselves, or sign out the
device they're using, from there.

- **New code** ends the old code *and* the old link. Devices already signed in
  stay signed in.
- **Turn access off** is reversible: turned back on, their devices work again with
  no code. **Delete** isn't.

### Making a device an admin

Admin belongs to a *device*, not a person, and is only ever set by hand in the
Supabase SQL editor. Nothing in the app or its API can grant it.

1. Find the device. Open the board on it first, so it's at the top:

   ```sql
   select d.id, m.label, d.user_agent, d.claimed_at, d.last_seen_at, d.is_admin
   from public.member_devices d
   join public.members m on m.id = d.member_id
   where d.revoked_at is null and m.revoked_at is null
     and m.label ilike '%jane%'          -- drop this line to list everyone
   order by d.last_seen_at desc nulls last;
   ```

2. Set the flag, using the `id` from step 1:

   ```sql
   update public.member_devices set is_admin = true where id = 'PASTE-DEVICE-ID';
   ```

3. Reload the app on that device and open `/admin`.

To take it away, the same with `is_admin = false`. The server checks the database
on every admin request, so that applies immediately. To see every admin device:

```sql
select d.id, m.label, d.user_agent, d.last_seen_at, d.revoked_at
from public.member_devices d join public.members m on m.id = d.member_id
where d.is_admin;
```

**Re-enrolling creates a new device row, which is not an admin.** After signing out
and entering the code again, clearing the browser's data, or moving to a new phone,
set the flag again on the new row. A phone's browser and its home-screen app are
two devices, too: flag the one you use.

## Managing access (admin CLI)

```
npm run access new "Jane S"        # create a member, print code + link
npm run access list                # members, devices used/max, status
npm run access revoke <id|label>   # turn off a member (boots all its devices, ≤1h)
npm run access restore <id|label>  # turn it back on
```

- `new` prints a `CODE` and `https://belter.cmssweb.com.au/?code=CODE`. Send
  either. Tell phone users to add to home screen first, then type the code.
- `list` shows `devices 1/3` usage per member.
- Revoking sets `revoked_at`; API calls are refused at once, and an open board
  drops to the code screen at its next session refresh.

## Smoke test

1. `npm run access new "Test"` → enter the code in the app → board loads.
2. Enter the same code on two more devices → works; a 4th → "already used on the
   maximum number of devices".
3. `npm run access revoke Test` → all those devices drop to the code screen ≤1h.

## Troubleshooting

- **"This browser is blocking cookies"** — allow cookies for the site, then enter
  the code again. It is normally caught before a device is used up; if not, sign
  the unused device out from `/admin`.
- **"Too many codes tried"** — wait 10 minutes. To clear it now:
  `delete from public.rate_limits where key like 'enrol:%';`
- **"Could not find the 'code'/'member_devices' …"** — schema migration not
  applied (or PostgREST cache stale). Run the migration; add
  `notify pgrst, 'reload schema';` or wait ~30s.
- **SQL editor "syntax error at end of input"** on `do $$ … $$` — the editor
  mangles dollar-quoting; the migration above is plain SQL with no such blocks.
- **`Assertion failed: … UV_HANDLE_CLOSING`** after a CLI command — harmless
  tsx/libuv exit noise on Windows; judge success by the line above it.

## Files

| Path | Role |          
|------|------|
| `components/AccessGate.tsx` | gate: code-entry form, enrol, refresh session |
| `app/api/enroll/route.ts` | code → device cookie (rate limited; enforces the device cap) |
| `app/api/session/route.ts` | device cookie → short-lived access JWT; DELETE signs out |
| `app/api/admin/**` | people and devices; every route calls `requireAdmin` |
| `app/admin/page.tsx`, `components/admin/` | the admin page |
| `app/api/incidents/route.ts` | GET members-only (verifies the access token); POST ingest key; DELETE service role key |
| `app/api/raw/route.ts` | the raw pager feed — members-only, same access token |
| `lib/access.ts` | mint/verify access tokens, `requireAdmin` (`jose`, `server-only`) |
| `lib/access-session.ts`, `lib/access-limit.ts` | the device cookie and token lookup; the enrolment limit |
| `lib/access-client.ts`, `lib/session-client.ts` | the browser's half: moving to the cookie, sign-out, `useSessionInfo` |
| `lib/access-code.ts` | code format, shared by the API and the CLI |
| `scripts/access.ts` | the `npm run access` admin CLI |
| `supabase/schema.sql` | `members` + `member_devices` + `authenticated`-only RLS |
