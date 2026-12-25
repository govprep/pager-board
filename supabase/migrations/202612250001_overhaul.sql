-- Reliability / access overhaul. Expand-only: the previously deployed app and
-- feeder keep working after this is applied, so it goes in BEFORE the deploy.
-- Safe to re-run.
begin;
-- Give up rather than queue behind a long transaction with every request that
-- checks a device queued behind us. If it does give up, just run it again.
set local lock_timeout = '5s';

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
