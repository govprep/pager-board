-- Run this once in the Supabase SQL editor (or via supabase db push) to create
-- the incidents table and enable the Realtime feed.

create table if not exists public.incidents (
  id            text        primary key,          -- incident number (stable dedup key)
  incident_no   text        not null default '',
  type          text        not null default '',
  unit          text        not null default '',
  location      text        not null default '',
  coords        jsonb,                             -- { lng, lat } | null
  fields        jsonb       not null default '{}',
  received_at   timestamptz not null default now(),
  raw           text        not null default ''
);

-- Keyset pagination order for the board (newest first, id as the tiebreaker).
-- Both columns, because listIncidents() in lib/store.ts orders on
-- (received_at desc, id desc) and pages with
-- `received_at.lt.X or (received_at.eq.X and id.lt.Y)`. On received_at alone the
-- tie-break half of that is a filter rather than a seek.
--
-- Deliberately NOT named incidents_received_at_idx: `if not exists` matches on
-- the name alone, so reusing it against a database that already has the
-- single-column index would silently keep the narrower one. Created first, then
-- the old one dropped, so the ordering is never unindexed in between.
create index if not exists incidents_received_at_id_idx
  on public.incidents (received_at desc, id desc);

drop index if exists public.incidents_received_at_idx;

-- Everything that looks a job up by its number rather than by row id. A board
-- row is keyed {incidentNo}-{unit}, so the primary key can't serve these:
--   lib/fbi.ts        .in("incident_no", …)  — on the ingest path, every batch
--                                              carrying a fire-weather job
--   lib/standdown.ts  .eq("incident_no", …)  — once per stand-down notice
--   feeder/push.ts    .in("incident_no", …)  — has this job alerted before?
-- Without it each of those sequentially scans the whole table. `pager_messages`
-- got the equivalent index when /raw shipped; `incidents` never did.
create index if not exists incidents_incident_no_idx
  on public.incidents (incident_no);

-- Row-level security: the board is members-only (SMS-OTP login), so reads
-- require a verified Supabase session. Anonymous sockets — including the
-- browser's Realtime subscription before sign-in — get nothing. Writes come
-- from the service role key (API routes + feeder), which bypasses RLS.
alter table public.incidents enable row level security;

-- Replaces the old public "allow_anon_read (using true)" policy. If you ran an
-- earlier schema, drop it first:  drop policy if exists "allow_anon_read" on public.incidents;
drop policy if exists "allow_anon_read" on public.incidents;

-- Dropped first so re-running this file replaces the policy instead of erroring
-- with "policy already exists".
drop policy if exists "allow_authenticated_read" on public.incidents;

create policy "allow_authenticated_read"
  on public.incidents for select
  to authenticated
  using (true);

-- Enable Realtime on this table so the browser client gets instant pushes.
-- (In the Supabase dashboard: Table Editor → incidents → Realtime toggle ON)
-- Or via SQL. Wrapped so re-running this file is a no-op instead of erroring
-- with "relation is already member of publication" (42710).
do $$
begin
  alter publication supabase_realtime add table public.incidents;
exception
  when duplicate_object then null;  -- already published
end
$$;

-- ── Slack bot ────────────────────────────────────────────────────────────────
-- Marks when a page was posted to Slack. NULL = not yet posted; the feeder's
-- Slack step claims rows where this is NULL, posts them, then stamps the time.
alter table public.incidents
  add column if not exists slacked_at timestamptz;

-- One row per real-world incident (keyed by incident number) recording the Slack
-- thread its pages post into. The first page of a number creates the parent
-- message and stores its ts here; later pages reply into the same thread.
create table if not exists public.incident_threads (
  incident_no text        primary key,
  channel     text        not null,
  thread_ts   text        not null,
  created_at  timestamptz not null default now()
);

-- ── Members / access (invite code → up to N devices) ─────────────────────────
-- Two tables, both service-role only:
--   members        — one row per person. Holds a short, typeable `code` (and a
--                    long link token) plus max_devices (default 3). Revoke the
--                    member to boot all their devices at once.
--   member_devices — one row per enrolled device/context. Entering the code (or
--                    opening the link) at /api/enroll mints a device its own
--                    device_token, up to the member's max_devices. The browser
--                    stores that token and refreshes it via /api/session.
-- A code (not just the link) matters because an installed iOS PWA has its own
-- storage jar — the user re-enrols it by typing the code inside the PWA, which is
-- why one code must cover a few devices (Safari tab + PWA + spare).
create table if not exists public.members (
  id           uuid        primary key default gen_random_uuid(),
  label        text        not null default '',   -- who the code is for, e.g. "Jane S"
  code         text,                                -- short, typeable enrol code
  token        text,                                -- legacy (pre-split); kept nullable for backfill validity
  invite_token text,                                -- long link token (?invite=… / ?code=…)
  max_devices  int         not null default 3,      -- how many devices this code may enrol
  created_at   timestamptz not null default now(),
  revoked_at   timestamptz                          -- non-null = access turned off (all devices)
);

-- One row per enrolled device/context. device_token is the browser's durable
-- credential; only /api/session accepts it. Cascades off the member.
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

-- Migration from the earlier single-row-per-device schema.
alter table public.members add column if not exists code         text;
alter table public.members add column if not exists invite_token text;
alter table public.members add column if not exists max_devices  int not null default 3;
alter table public.members add column if not exists token        text;  -- legacy, pre-split
alter table public.members add column if not exists device_token text;  -- legacy, pre-split
alter table public.members add column if not exists claimed_at   timestamptz; -- legacy
alter table public.members add column if not exists user_agent   text;  -- legacy
alter table public.members add column if not exists last_seen_at timestamptz; -- legacy (now on member_devices)
alter table public.members alter column token drop not null;

-- Move already-enrolled devices (old members.device_token) into member_devices.
insert into public.member_devices (member_id, device_token, user_agent, claimed_at, last_seen_at)
select id, coalesce(device_token, token), user_agent, coalesce(claimed_at, created_at), last_seen_at
from public.members
where coalesce(device_token, token) is not null
on conflict (device_token) do nothing;

-- Give every member a code if it lacks one (hex from a uuid — unambiguous chars).
update public.members
  set code = upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))
where code is null;

create unique index if not exists members_code_key on public.members (lower(code));

alter table public.members enable row level security;
-- No anon policies: only the service role (API routes) reads/writes this.

-- ── Web push (PWA phone notifications) ───────────────────────────────────────
-- Marks when a page fired a push notification. NULL = not yet pushed; the
-- feeder's push step claims rows where this is NULL, sends, then stamps the time.
-- Same self-filtering pattern as slacked_at so re-upserts never double-notify.
alter table public.incidents
  add column if not exists pushed_at timestamptz;

-- One row per browser/device push subscription. Written by the subscribe API
-- (service role), read by the feeder to know who to notify. Endpoint is the
-- stable per-subscription URL the push service hands us.
create table if not exists public.push_subscriptions (
  endpoint   text        primary key,
  p256dh     text        not null,
  auth       text        not null,
  created_at timestamptz not null default now()
);

alter table public.push_subscriptions enable row level security;
-- No anon policies: only the service role (API routes + feeder) touches this.

-- Per-device notification preferences (see lib/alert-prefs.ts). Two independent,
-- OR'd lists, because the agencies page differently: RFS pages carry an address
-- whose LGA we match, FRNSW pages carry only a turnout number.
--   alert_all — true (the default) means every incident, ignoring both lists, so
--               devices subscribed before this shipped keep behaving as they did.
--   lgas      — LGA names as picked, e.g. {WINGECARRIBEE,"CENTRAL COAST"}.
--               Compared on a normalised key, so spelling variants still match.
--   stations  — FRNSW turnout numbers, leading zeros stripped, e.g. {428,385}.
alter table public.push_subscriptions
  add column if not exists alert_all boolean not null default true;
alter table public.push_subscriptions
  add column if not exists lgas      text[]  not null default '{}';
alter table public.push_subscriptions
  add column if not exists stations  text[]  not null default '{}';

-- Opt-in to the daily BOM fire danger summary (scripts/fire-ratings.ts). Its own
-- setting, independent of the area lists above — the digest is a once-a-day
-- statewide notice, not an incident in a patch. Default false: a true opt-in, so
-- the digest reaches only devices that have turned it on.
alter table public.push_subscriptions
  add column if not exists fire_digest boolean not null default false;

-- Which physical device this subscription belongs to: a SHA-256 of the device's
-- durable invite token (never the token itself). Push services hand out a new
-- endpoint when they rotate a subscription, which used to leave the old row
-- behind — still enrolled, still on the preferences it had, quietly pushing
-- alongside the new one. Subscribing now carries the old row's preferences onto
-- the new endpoint and deletes it. Null on rows written before this shipped, and
-- on browsers that haven't enrolled (crypto.subtle needs a secure context).
alter table public.push_subscriptions
  add column if not exists device_key text;
create index if not exists push_subscriptions_device_key_idx
  on public.push_subscriptions (device_key) where device_key is not null;

-- When this device last picked its areas. Null means it has never opened the
-- picker — the alert_all above is a default it never asked for, not a choice —
-- so the board offers the picker once, and `npm run alerts` can tell the two
-- apart.
alter table public.push_subscriptions
  add column if not exists prefs_set_at timestamptz;

-- Adding that column leaves it null on every existing row, including devices
-- that plainly did choose — they just chose before there was anywhere to record
-- it, and would be told to pick areas they had already picked. A row can only
-- have got off the alert_all default, or acquired a list, through the picker,
-- so treat that as the choice it was. Devices still on "everything" with both
-- lists empty are the genuinely unasked ones and stay null.
update public.push_subscriptions
   set prefs_set_at = created_at
 where prefs_set_at is null
   and (alert_all = false
        or coalesce(array_length(lgas, 1), 0) > 0
        or coalesce(array_length(stations, 1), 0) > 0);

-- ── Fire Behaviour Index ─────────────────────────────────────────────────────
-- Nearest BOM AWS station's current primary/secondary FBI, looked up at ingest
-- time from the incident's coordinates (see lib/fbi.ts). NULL for every
-- incident that isn't an RFS vegetation-fire-type call with coordinates —
-- which rules FRNSW pages out outright, since they carry no coordinates at all.
alter table public.incidents add column if not exists primary_fbi      numeric;
alter table public.incidents add column if not exists secondary_fbi    numeric;
alter table public.incidents add column if not exists fbi_station      text;
alter table public.incidents add column if not exists fbi_distance_km  numeric;
-- When the BOM station took the reading these numbers came from — shown in
-- the modal so a stale figure (see the throttle in lib/fbi.ts) reads honestly.
alter table public.incidents add column if not exists fbi_observed_at  timestamptz;
-- When *we* last looked it up, keyed per incident_no rather than per row: a
-- job re-paged to a second brigade a minute later reuses this figure instead
-- of hitting BOM again. Bookkeeping only — not read by the board.
alter table public.incidents add column if not exists fbi_computed_at  timestamptz;
-- Raw station reading behind the FBI — temp, humidity, wind speed/gust/dir —
-- for the modal's Weather tab. { tempC, humidityPct, windDir, windSpdKmh,
-- windGustKmh } | null. One JSONB column rather than five, matching the
-- `fields` column's precedent for a per-row grab-bag.
alter table public.incidents add column if not exists fbi_observation   jsonb;

-- ── Stand-down flags ─────────────────────────────────────────────────────────
-- Set when a STOP / STAND DOWN / NNTA message arrives referencing this incident
-- number (see lib/standdown.ts). NULL = not stood down. Stamped on every row
-- sharing that incident_no, so the flag shows regardless of which row the
-- board picks as the group's representative.
alter table public.incidents
  add column if not exists stopped_at timestamptz;

-- One row per (incident, device) following a job's later unit pages. The feeder
-- reads this to know who to notify when a new unit is added to an already-known
-- incident ("CMEASCR1 was added to RINGWOOD RD"). Cascades off push_subscriptions
-- so pruning a dead endpoint clears its follows too.
--
-- Rows arrive two ways: the incident modal's Follow button, and automatically for
-- each device a new-incident alert reached that has narrowed to areas
-- (feeder/push.ts) — never for an alert-everything device, which would follow all
-- of NSW. That still makes this far bigger than the handful of taps it once held,
-- so the feeder sweeps rows older than PUSH_FOLLOW_TTL_DAYS (7) hourly — a
-- week-old job has no more appliances coming.
create table if not exists public.incident_subscriptions (
  incident_no text        not null,
  endpoint    text        not null references public.push_subscriptions(endpoint) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (incident_no, endpoint)
);

create index if not exists incident_subscriptions_incident_no_idx
  on public.incident_subscriptions (incident_no);

alter table public.incident_subscriptions enable row level security;
-- No anon policies: only the service role (API routes + feeder) touches this.

-- ── Raw pager feed ───────────────────────────────────────────────────────────
-- Every line every source sees, BEFORE the board filter. `incidents` is a
-- heavily filtered view (numbered RFS/FRNSW jobs only); this table is the
-- firehose behind it — SES traffic, decode noise, test pages, stand-downs and
-- number-less pages all land here, tagged with what the pipeline did with them.
-- Powers the /raw page.
--
-- Deduplicated by content: `hash` is sha256 of the whitespace-normalised line,
-- so the same page arriving from pocsag + telegram + rfspager is ONE row
-- listing all three sources, with seen_count counting the repeats.
create table if not exists public.pager_messages (
  hash          text        primary key,               -- sha256(normalised raw)
  raw           text        not null,                  -- normalised line as it arrived
  status        text        not null default 'dropped', -- incident | standdown | dropped
  incident_no   text,                                  -- when the line carries one
  capcode       text,                                  -- pager capcode, e.g. 0125111
  agency        text,                                  -- FRNSW, Lower Hunter, …
  origin        text,                                  -- brigade/station, e.g. "251 Cardiff"
  sources       text[]      not null default '{}',     -- every feeder that reported it
  received_at   timestamptz not null default now(),    -- earliest known message time
  first_seen_at timestamptz not null default now(),    -- when we first recorded it
  last_seen_at  timestamptz not null default now(),    -- most recent re-report
  seen_count    int         not null default 1
);

-- Keyset pagination order for /raw (newest first, hash as the tiebreaker).
create index if not exists pager_messages_received_at_idx
  on public.pager_messages (received_at desc, hash desc);

-- Status filter chips on /raw.
create index if not exists pager_messages_status_idx
  on public.pager_messages (status);

-- The Messages tab on the board's incident card pulls every line of one job.
-- Partial: most rows carry no number, and none of those are ever looked up.
create index if not exists pager_messages_incident_no_idx
  on public.pager_messages (incident_no)
  where incident_no is not null;

-- Added after the first release, so existing installs get them too.
alter table public.pager_messages add column if not exists capcode text;
alter table public.pager_messages add column if not exists agency  text;
alter table public.pager_messages add column if not exists origin  text;

-- Members-only, exactly like incidents: reads require a verified session, and
-- writes come from the service role (feeder + API routes), which bypasses RLS.
alter table public.pager_messages enable row level security;

drop policy if exists "allow_authenticated_read_raw" on public.pager_messages;
create policy "allow_authenticated_read_raw"
  on public.pager_messages for select
  to authenticated
  using (true);

-- Live pushes to /raw, same as the board gets.
do $$
begin
  alter publication supabase_realtime add table public.pager_messages;
exception
  when duplicate_object then null;  -- already published
end
$$;

-- Upsert a batch of raw lines, merging duplicates instead of inserting them
-- twice. Called by lib/raw-feed.ts:recordRawMessages().
--
-- The batch is grouped by hash first, because ON CONFLICT DO UPDATE cannot
-- touch the same row twice in one statement (a batch legitimately contains the
-- same line more than once). On conflict we keep the EARLIEST received_at (the
-- message's real time), extend last_seen_at, union the sources, and let a later
-- 'incident' classification win over an earlier 'dropped' one.
create or replace function public.record_pager_messages(payload jsonb)
returns void
language sql
as $$
  insert into public.pager_messages
    (hash, raw, status, incident_no, capcode, agency, origin,
     sources, received_at, first_seen_at, last_seen_at, seen_count)
  select
    t.hash,
    min(t.raw),          -- identical within a hash group (raw is normalised)
    max(t.status),       -- text order happens to rank standdown > incident > dropped
    min(t.incident_no),  -- aggregates skip NULLs, so a number wins over none
    min(t.capcode),
    min(t.agency),
    min(t.origin),
    array_agg(distinct t.source),
    min(t.received_at),
    now(),
    max(t.received_at),
    count(*)::int
  from (
    select
      m ->> 'hash'        as hash,
      m ->> 'raw'         as raw,
      m ->> 'status'      as status,
      m ->> 'incident_no' as incident_no,
      m ->> 'capcode'     as capcode,
      m ->> 'agency'      as agency,
      m ->> 'origin'      as origin,
      m ->> 'source'      as source,
      coalesce((m ->> 'received_at')::timestamptz, now()) as received_at
    from jsonb_array_elements(payload) as m
  ) t
  where t.hash is not null and t.raw is not null
  group by t.hash
  on conflict (hash) do update set
    seen_count   = pager_messages.seen_count + excluded.seen_count,
    last_seen_at = greatest(pager_messages.last_seen_at, excluded.last_seen_at),
    received_at  = least(pager_messages.received_at, excluded.received_at),
    incident_no  = coalesce(pager_messages.incident_no, excluded.incident_no),
    -- Same line seen again, this time from a source that knows the brigade:
    -- fill the blanks, never overwrite what we already have.
    capcode      = coalesce(pager_messages.capcode, excluded.capcode),
    agency       = coalesce(pager_messages.agency,  excluded.agency),
    origin       = coalesce(pager_messages.origin,  excluded.origin),
    sources      = (
      select array_agg(distinct s)
      from unnest(pager_messages.sources || excluded.sources) as s
    ),
    status       = case
                     when pager_messages.status = 'dropped' then excluded.status
                     else pager_messages.status
                   end;
$$;

-- Only the feeder and the API routes (service role) may write the raw feed.
-- Without this, EXECUTE defaults to PUBLIC and any enrolled member could inject
-- rows through PostgREST's RPC endpoint.
revoke all on function public.record_pager_messages(jsonb) from public;
grant execute on function public.record_pager_messages(jsonb) to service_role;

-- One-time backfill so /raw isn't empty on the day this ships. Everything
-- already on the board is, by definition, a line that came over the air — we
-- just no longer have the lines that were filtered out before this table
-- existed. Those only start accumulating once the new feeder runs.
--
-- The hash expression here MUST match normalizeRaw()/rawHash() in
-- lib/raw-feed.ts, or backfilled rows won't dedupe against live ones.
insert into public.pager_messages
  (hash, raw, status, incident_no, sources, received_at, first_seen_at, last_seen_at, seen_count)
select
  encode(sha256(convert_to(btrim(regexp_replace(i.raw, '\s+', ' ', 'g')), 'UTF8')), 'hex'),
  btrim(regexp_replace(min(i.raw), '\s+', ' ', 'g')),
  'incident',
  min(i.incident_no),
  array['backfill'],
  min(i.received_at),
  now(),
  max(i.received_at),
  count(*)::int
from public.incidents i
where btrim(coalesce(i.raw, '')) <> ''
group by encode(sha256(convert_to(btrim(regexp_replace(i.raw, '\s+', ' ', 'g')), 'UTF8')), 'hex')
on conflict (hash) do nothing;

-- Security hardening (also shipped as a versioned migration).
-- Apply to an existing schema before deploying the hardened app and feeder.
begin;

alter table public.incident_threads enable row level security;
revoke all on public.incident_threads from anon, authenticated;

-- Membership checks run as the owner so the credentials tables stay private.
create or replace function public.is_active_device()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.member_devices d
    join public.members m on m.id = d.member_id
    where d.id = (select auth.uid())
      and d.revoked_at is null and m.revoked_at is null
  );
$$;
revoke all on function public.is_active_device() from public, anon;
grant execute on function public.is_active_device() to authenticated, service_role;

drop policy if exists "allow_anon_read" on public.incidents;
drop policy if exists "allow_authenticated_read" on public.incidents;
create policy "allow_authenticated_read" on public.incidents
  for select to authenticated using ((select public.is_active_device()));
drop policy if exists "allow_authenticated_read_raw" on public.pager_messages;
create policy "allow_authenticated_read_raw" on public.pager_messages
  for select to authenticated using ((select public.is_active_device()));

-- Lock the member for the whole count/insert transaction. Every enrollment of
-- that member serializes here, across all Vercel instances.
create or replace function public.enroll_device(
  p_code text, p_device_token text, p_user_agent text
)
returns table(device_token text, error_code text)
language plpgsql
set search_path = ''
as $$
declare
  member_row public.members%rowtype;
  device_count bigint;
begin
  if p_code is null or length(p_code) < 1 or length(p_code) > 256
     or p_device_token is null or length(p_device_token) <> 32 then
    return query select null::text, 'invalid_code'::text;
    return;
  end if;

  select m.* into member_row from public.members m
    where lower(m.code) = lower(regexp_replace(p_code, '[^A-Za-z0-9]', '', 'g'))
    for update;
  if not found then
    select m.* into member_row from public.members m
      where m.invite_token = p_code for update;
  end if;
  if member_row.id is null or member_row.revoked_at is not null then
    return query select null::text, 'invalid_code'::text;
    return;
  end if;

  select count(*) into device_count from public.member_devices d
    where d.member_id = member_row.id and d.revoked_at is null;
  if device_count >= member_row.max_devices then
    return query select null::text, 'device_limit'::text;
    return;
  end if;

  insert into public.member_devices(member_id, device_token, user_agent, last_seen_at)
    values (member_row.id, p_device_token, left(p_user_agent, 400), now());
  return query select p_device_token, null::text;
end;
$$;
revoke all on function public.enroll_device(text, text, text) from public, anon, authenticated;
grant execute on function public.enroll_device(text, text, text) to service_role;

alter table public.push_subscriptions
  add column if not exists device_id uuid references public.member_devices(id) on delete cascade;

-- Preserve subscriptions that can be tied to an enrolled device. Unmatched
-- legacy rows remain for reconciliation; the feeder must not send to them.
update public.push_subscriptions s set device_id = d.id
  from public.member_devices d
  where s.device_id is null
    and s.device_key = encode(sha256(convert_to(d.device_token, 'UTF8')), 'hex');

create index if not exists push_subscriptions_device_id_idx
  on public.push_subscriptions(device_id) where device_id is not null;
create index if not exists incident_subscriptions_endpoint_idx
  on public.incident_subscriptions(endpoint);
create index if not exists incident_subscriptions_created_at_idx
  on public.incident_subscriptions(created_at);
create index if not exists pager_messages_status_received_at_hash_idx
  on public.pager_messages(status, received_at desc, hash desc);
create index if not exists pager_messages_incident_received_at_hash_idx
  on public.pager_messages(incident_no, received_at desc, hash desc)
  where incident_no is not null;

-- Dedupe key for the daily BOM Fire Danger Ratings push (scripts/fire-ratings.ts).
-- A single row remembers the "Issued at …" line last summarised and pushed, so
-- the 16:20 and 16:30 cron runs don't double-send and a restart doesn't re-send.
-- Server-only: written and read by the service role; the board never needs it.
create table if not exists public.fire_ratings_state (
  id        boolean     primary key default true,
  issued    text        not null,                 -- BOM "Issued at …" line last pushed
  pushed_at timestamptz not null default now(),
  constraint fire_ratings_state_singleton check (id)
);
alter table public.fire_ratings_state enable row level security;

commit;

-- ── Overhaul (also shipped as migrations/202612250001_overhaul.sql) ──
-- Reliability / access overhaul. Expand-only: the previously deployed app and
-- feeder keep working after this is applied, so it goes in BEFORE the deploy.
-- Safe to re-run.
begin;

-- ── Push delivery ledger + queue ────────────────────────────────────────────
-- One row per (device, thing worth telling it). `dedupe_key` makes "has THIS
-- device been told about THIS job?" a fact, instead of inferring it from
-- incidents.pushed_at — which marked a job handled for everyone as soon as its
-- first, often address-poor, page arrived.
create table if not exists public.push_deliveries (
  id              bigint      generated always as identity primary key,
  device_id       uuid        not null references public.member_devices(id) on delete cascade,
  group_key       text        not null,
  kind            text        not null check (kind in ('new','update','broadcast','test')),
  dedupe_key      text        not null,
  payload         jsonb       not null default '{}',
  status          text        not null default 'pending'
                  check (status in ('pending','sent','failed','expired','suppressed')),
  attempts        int         not null default 0,
  next_attempt_at timestamptz not null default now(),
  expires_at      timestamptz not null,
  created_at      timestamptz not null default now(),
  sent_at         timestamptz,
  last_status     int,
  last_error      text,
  unique (device_id, dedupe_key)
);
create index if not exists push_deliveries_due_idx
  on public.push_deliveries (next_attempt_at) where status = 'pending';
create index if not exists push_deliveries_group_idx on public.push_deliveries (group_key);
create index if not exists push_deliveries_created_idx on public.push_deliveries (created_at);
alter table public.push_deliveries enable row level security;
revoke all on public.push_deliveries from anon, authenticated;

-- Lease due rows to one sender. The feeder and the daily digest script are
-- separate processes; SKIP LOCKED plus the lease stops both sending one row.
create or replace function public.claim_push_deliveries(p_limit int, p_lease_seconds int default 60)
returns setof public.push_deliveries
language sql set search_path = ''
as $$
  update public.push_deliveries d
     set attempts = d.attempts + 1,
         next_attempt_at = now() + make_interval(secs => p_lease_seconds)
   where d.id in (
     select q.id from public.push_deliveries q
      where q.status = 'pending' and q.next_attempt_at <= now() and q.expires_at > now()
      order by q.next_attempt_at, q.id
      limit least(greatest(p_limit, 1), 500)
      for update skip locked)
  returning d.*;
$$;
revoke all on function public.claim_push_deliveries(int, int) from public, anon, authenticated;
grant execute on function public.claim_push_deliveries(int, int) to service_role;

alter table public.push_subscriptions add column if not exists last_success_at timestamptz;
alter table public.push_subscriptions add column if not exists last_failure_at timestamptz;
alter table public.push_subscriptions add column if not exists last_error      text;
-- Minutes after midnight, Australia/Sydney; both null = off. May wrap midnight.
alter table public.push_subscriptions add column if not exists quiet_start smallint
  check (quiet_start between 0 and 1439);
alter table public.push_subscriptions add column if not exists quiet_end smallint
  check (quiet_end between 0 and 1439);

-- Treat jobs alerted by the previous feeder as already delivered, so the switch
-- doesn't re-alert them. A narrowed device's proof is its auto-follow row.
-- The feeder calls this at startup, but it is for the switch-over only: once the
-- ledger holds a real alert it does nothing. Later on a follow is NOT proof (a
-- member can follow a job by hand, or the process can die between saving a follow
-- and saving its alert), and taking it as such would silence a callout.
create or replace function public.seed_push_deliveries()
returns void language sql set search_path = ''
as $$
  insert into public.push_deliveries
    (device_id, group_key, kind, dedupe_key, status, expires_at, sent_at)
  select s.device_id, j.incident_no, 'new', 'new:' || j.incident_no, 'sent', now(), j.pushed_at
    from (select incident_no, min(pushed_at) as pushed_at from public.incidents
           where pushed_at is not null and incident_no <> ''
             and received_at > now() - interval '24 hours'
           group by incident_no) j
    join public.push_subscriptions s on s.device_id is not null
   where not exists (select 1 from public.push_deliveries d where d.kind in ('new','update'))
     and (s.alert_all or exists (
       select 1 from public.incident_subscriptions f
        where f.endpoint = s.endpoint and f.incident_no = j.incident_no))
  on conflict (device_id, dedupe_key) do nothing;
$$;
revoke all on function public.seed_push_deliveries() from public, anon, authenticated;
grant execute on function public.seed_push_deliveries() to service_role;

-- Move a device's settings and follows from its older endpoints onto the
-- current one and retire the old rows, atomically. Returns how many retired.
create or replace function public.adopt_push_endpoint(p_device_id uuid, p_endpoint text)
returns int language plpgsql set search_path = ''
as $$
declare
  old_row public.push_subscriptions%rowtype;
  retired int;
begin
  perform 1 from public.push_subscriptions s
    where s.device_id = p_device_id order by s.endpoint for update;
  if not exists (select 1 from public.push_subscriptions s
                  where s.device_id = p_device_id and s.endpoint = p_endpoint) then
    return 0;
  end if;
  select * into old_row from public.push_subscriptions s
    where s.device_id = p_device_id and s.endpoint <> p_endpoint and s.prefs_set_at is not null
    order by s.prefs_set_at desc limit 1;
  if found then
    update public.push_subscriptions s set
      alert_all = old_row.alert_all, lgas = old_row.lgas, stations = old_row.stations,
      fire_digest = old_row.fire_digest, quiet_start = old_row.quiet_start,
      quiet_end = old_row.quiet_end, prefs_set_at = old_row.prefs_set_at
    where s.endpoint = p_endpoint and s.prefs_set_at is null;
  end if;
  insert into public.incident_subscriptions (incident_no, endpoint, created_at)
  select f.incident_no, p_endpoint, max(f.created_at)
    from public.incident_subscriptions f
    join public.push_subscriptions s on s.endpoint = f.endpoint
   where s.device_id = p_device_id and s.endpoint <> p_endpoint
   group by f.incident_no
  on conflict (incident_no, endpoint) do nothing;
  delete from public.push_subscriptions s
    where s.device_id = p_device_id and s.endpoint <> p_endpoint;
  get diagnostics retired = row_count;
  return retired;
end;
$$;
revoke all on function public.adopt_push_endpoint(uuid, text) from public, anon, authenticated;
grant execute on function public.adopt_push_endpoint(uuid, text) to service_role;

-- ── Device credentials + admin flag ─────────────────────────────────────────
-- Admin is switched on by hand, per device, and nowhere else:
--   update public.member_devices set is_admin = true where id = '…';
alter table public.member_devices add column if not exists is_admin boolean not null default false;
-- sha256 hex of the device token. New devices store only this. Plaintext tokens
-- stay until every client has moved over; a later migration clears them.
alter table public.member_devices add column if not exists token_hash text;
alter table public.member_devices alter column device_token drop not null;
update public.member_devices
   set token_hash = encode(sha256(convert_to(device_token, 'UTF8')), 'hex')
 where token_hash is null and device_token is not null;
create unique index if not exists member_devices_token_hash_key on public.member_devices (token_hash);

-- enroll_device() is left in place for the app version still running.
create or replace function public.enroll_device_v2(p_code text, p_token_hash text, p_user_agent text)
returns table(device_id uuid, error_code text)
language plpgsql set search_path = ''
as $$
declare
  member_row public.members%rowtype;
  device_count bigint;
  new_id uuid;
begin
  if p_code is null or length(p_code) not between 1 and 256
     or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    return query select null::uuid, 'invalid_code'::text; return;
  end if;
  select m.* into member_row from public.members m
    where lower(m.code) = lower(regexp_replace(p_code, '[^A-Za-z0-9]', '', 'g')) for update;
  if not found then
    select m.* into member_row from public.members m where m.invite_token = p_code for update;
  end if;
  if member_row.id is null or member_row.revoked_at is not null then
    return query select null::uuid, 'invalid_code'::text; return;
  end if;
  select count(*) into device_count from public.member_devices d
    where d.member_id = member_row.id and d.revoked_at is null;
  if device_count >= member_row.max_devices then
    return query select null::uuid, 'device_limit'::text; return;
  end if;
  insert into public.member_devices(member_id, token_hash, user_agent, last_seen_at)
    values (member_row.id, p_token_hash, left(p_user_agent, 400), now())
    returning id into new_id;
  return query select new_id, null::text;
end;
$$;
revoke all on function public.enroll_device_v2(text, text, text) from public, anon, authenticated;
grant execute on function public.enroll_device_v2(text, text, text) to service_role;

-- Fixed-window limiter shared by every serverless instance. True = allowed.
create table if not exists public.rate_limits (
  key          text        primary key,
  window_start timestamptz not null default now(),
  hits         int         not null default 0
);
alter table public.rate_limits enable row level security;
revoke all on public.rate_limits from anon, authenticated;
create or replace function public.check_rate_limit(p_key text, p_limit int, p_window_seconds int)
returns boolean language plpgsql set search_path = ''
as $$
declare n int;
begin
  delete from public.rate_limits r where r.window_start < now() - interval '1 day';
  insert into public.rate_limits as r (key, window_start, hits) values (p_key, now(), 1)
  on conflict (key) do update set
    hits = case when r.window_start < now() - make_interval(secs => p_window_seconds)
                then 1 else r.hits + 1 end,
    window_start = case when r.window_start < now() - make_interval(secs => p_window_seconds)
                then now() else r.window_start end
  returning hits into n;
  return n <= p_limit;
end;
$$;
revoke all on function public.check_rate_limit(text, int, int) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, int, int) to service_role;

-- ── Feeder health ───────────────────────────────────────────────────────────
create table if not exists public.feeder_health (
  source          text        primary key,  -- 'pocsag', 'telegram', …; '_feeder' = the process
  last_ok_at      timestamptz,              -- last successful poll / live connection
  last_message_at timestamptz,
  last_error      text,
  last_error_at   timestamptz,
  detail          jsonb       not null default '{}',
  updated_at      timestamptz not null default now()
);
alter table public.feeder_health enable row level security;
revoke all on public.feeder_health from anon, authenticated;

-- Spelled out because Supabase no longer grants new tables to its own API roles
-- by default. Without this every alert and every enrolment fails, and only once
-- the new app and feeder are running.
grant select, insert, update, delete
  on public.push_deliveries, public.rate_limits, public.feeder_health to service_role;

commit;
notify pgrst, 'reload schema';

-- A new Supabase project grants none of this by default any more. RLS above
-- still decides which rows a signed-in device can see.
grant select, insert, update, delete on all tables in schema public to service_role;
grant select on public.incidents, public.pager_messages to authenticated;
