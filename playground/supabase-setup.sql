-- SiegeSeal Playground A: one shared room for up to 5 people, stored in Supabase.
--
-- Run this once: Supabase dashboard → SQL Editor → New query → paste → Run.
-- Safe to run again (it replaces the functions and keeps today's data).
--
-- Rules, all enforced here in the database (no browser can get around them):
--   * at most 5 members, each with a unique username (case-insensitive)
--   * at most 100 messages per day (edits and deletes don't count)
--   * only the sender can edit or delete a message
--   * everything is wiped at midnight (Asia/Kolkata by default)
--   * anyone with the link can read; only members can write
--
-- (Every UPDATE has a WHERE clause: Supabase refuses unqualified updates from the API.)
--
-- Nobody can touch the tables directly: row-level security is on with no
-- policies, and every read or write goes through the functions below.

-- ---- settings --------------------------------------------------------------------
create table if not exists public.playground_settings (
  id           boolean primary key default true check (id),
  join_code    text,                                   -- null: anyone with the link may join
  time_zone    text   not null default 'Asia/Kolkata', -- whose midnight wipes the room
  max_members  int    not null default 5   check (max_members between 1 and 5),
  max_messages int    not null default 100 check (max_messages between 1 and 100),
  current_day  date,                                   -- the day the data belongs to
  rev          bigint not null default 0               -- bumped on every change; lets idle polls stay tiny
);
insert into public.playground_settings (id) values (true) on conflict (id) do nothing;

-- To require a join code, run (with your own code):
--   update public.playground_settings set join_code = 'river-otter-42' where id;
-- To let anyone with the link join again:
--   update public.playground_settings set join_code = null where id;

-- ---- data -------------------------------------------------------------------------------
create table if not exists public.playground_members (
  uid       uuid primary key,                          -- the member's anonymous Supabase user
  username  text not null,
  pub       text not null check (pub ~ '^[0-9a-f]{64}$'), -- Ed25519 public key that signs their messages
  joined_at timestamptz not null default now()
);
create unique index if not exists playground_members_username on public.playground_members (lower(username));

create table if not exists public.playground_messages (
  mid        text primary key check (mid ~ '^[0-9a-f]{16}$'),
  uid        uuid not null references public.playground_members (uid) on delete cascade,
  version    int  not null check (version >= 1),
  body       text not null,
  deleted    boolean not null default false,
  signed_at  bigint not null,                          -- the time inside the signature
  sig        text not null check (sig ~ '^[0-9a-f]{128}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.playground_day (
  day    date primary key,
  posted int  not null default 0
);

alter table public.playground_settings enable row level security;
alter table public.playground_members  enable row level security;
alter table public.playground_messages enable row level security;
alter table public.playground_day      enable row level security;
revoke all on public.playground_settings, public.playground_members, public.playground_messages, public.playground_day from anon, authenticated;

-- ---- helpers (not callable from the browser) --------------------------------------------
create or replace function public.playground_today() returns date
language sql stable set search_path = public as $$
  select (now() at time zone (select time_zone from public.playground_settings))::date;
$$;

-- Forget everything: messages, members and the day's count.
create or replace function public.playground_wipe() returns void
language plpgsql security definer set search_path = public as $$
begin
  truncate public.playground_messages, public.playground_members, public.playground_day;
  update public.playground_settings set current_day = public.playground_today(), rev = rev + 1 where id;
end $$;

-- Every call starts here: serialise writers, and wipe if midnight has passed
-- since the last call (so the room resets even if the nightly job didn't run).
create or replace function public.playground_begin() returns date
language plpgsql security definer set search_path = public as $$
declare
  today date := public.playground_today();
begin
  perform pg_advisory_xact_lock(hashtext('siegeseal-playground'));
  if (select current_day from public.playground_settings) is distinct from today then
    perform public.playground_wipe();
  end if;
  return today;
end $$;

create or replace function public.playground_fail(msg text, code text) returns void
language plpgsql as $$
begin
  raise exception using message = msg, detail = code, errcode = 'P0001';
end $$;

create or replace function public.playground_check_body(p_body text) returns void
language plpgsql as $$
begin
  if p_body is null or length(btrim(p_body)) = 0 then perform public.playground_fail('Write something first.', 'empty'); end if;
  if char_length(p_body) > 500 then perform public.playground_fail('Keep messages under 500 characters.', 'too_long'); end if;
end $$;

create or replace function public.playground_check_sig(p_signed_at bigint, p_sig text) returns void
language plpgsql as $$
begin
  if p_sig is null or p_sig !~ '^[0-9a-f]{128}$' or p_signed_at is null then
    perform public.playground_fail('The message must be signed.', 'unsigned');
  end if;
end $$;

-- ---- what the browser calls ---------------------------------------------------------------

-- Read the room. Anyone may call it. p_rev: the rev the caller already has;
-- if nothing changed since, only a few bytes come back.
create or replace function public.playground_state(p_rev bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  today date := public.playground_begin();
  s public.playground_settings;
  me uuid := auth.uid();
  base jsonb;
begin
  select * into s from public.playground_settings;
  base := jsonb_build_object(
    'rev', s.rev,
    'now', floor(extract(epoch from now())),
    'next_wipe', floor(extract(epoch from ((today + 1)::timestamp at time zone s.time_zone))),
    'time_zone', s.time_zone,
    'me', (select username from public.playground_members where uid = me));
  if p_rev is not null and p_rev = s.rev then
    return base || jsonb_build_object('unchanged', true);
  end if;
  return base || jsonb_build_object(
    'max_members', s.max_members,
    'max_messages', s.max_messages,
    'join_code_required', s.join_code is not null,
    'posted', coalesce((select posted from public.playground_day where day = today), 0),
    'members', coalesce((
      select jsonb_agg(jsonb_build_object('username', m.username, 'pub', m.pub, 'joined_at', floor(extract(epoch from m.joined_at)), 'me', coalesce(m.uid = me, false)) order by m.joined_at)
      from public.playground_members m), '[]'::jsonb),
    'messages', coalesce((
      select jsonb_agg(jsonb_build_object(
        'mid', g.mid, 'username', m.username, 'version', g.version, 'body', g.body, 'deleted', g.deleted,
        'signed_at', g.signed_at, 'sig', g.sig, 'mine', coalesce(g.uid = me, false),
        'created_at', floor(extract(epoch from g.created_at)), 'updated_at', floor(extract(epoch from g.updated_at)))
        order by g.created_at, g.mid)
      from public.playground_messages g join public.playground_members m on m.uid = g.uid), '[]'::jsonb));
end $$;

-- Take one of the five places.
create or replace function public.playground_join(p_username text, p_pub text, p_code text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  s public.playground_settings;
  name text := btrim(regexp_replace(coalesce(p_username, ''), '\s+', ' ', 'g'));
  existing text;
begin
  if me is null then perform public.playground_fail('Sign-in failed. Reload the page and try again.', 'no_session'); end if;
  perform public.playground_begin();
  select * into s from public.playground_settings;
  select username into existing from public.playground_members where uid = me;
  if existing is not null then
    if lower(existing) = lower(name) then return jsonb_build_object('username', existing); end if;
    perform public.playground_fail(format('You already joined as %s.', existing), 'already_joined');
  end if;
  if s.join_code is not null and p_code is distinct from s.join_code then
    perform public.playground_fail('That join code is not right.', 'bad_code');
  end if;
  if name = '' or char_length(name) > 24 then perform public.playground_fail('Usernames are 1 to 24 characters.', 'bad_name'); end if;
  if name !~ '^[[:alnum:] _.-]+$' then perform public.playground_fail('Use letters, numbers, spaces, dots, dashes or underscores.', 'bad_name'); end if;
  if p_pub is null or p_pub !~ '^[0-9a-f]{64}$' then perform public.playground_fail('Your browser sent an invalid signing key.', 'bad_key'); end if;
  if exists (select 1 from public.playground_members where lower(username) = lower(name)) then
    perform public.playground_fail(format('The username "%s" is already taken. Pick another one.', name), 'username_taken');
  end if;
  if (select count(*) from public.playground_members) >= s.max_members then
    perform public.playground_fail(format('The playground is full: all %s places are taken until midnight.', s.max_members), 'room_full');
  end if;
  insert into public.playground_members (uid, username, pub) values (me, name, p_pub);
  update public.playground_settings set rev = rev + 1 where id;
  return jsonb_build_object('username', name);
end $$;

create or replace function public.playground_post(p_mid text, p_body text, p_signed_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  today date := public.playground_begin();
  lim int := (select max_messages from public.playground_settings);
  n int;
begin
  if not exists (select 1 from public.playground_members where uid = me) then
    perform public.playground_fail('Join the playground first (the room may have been reset at midnight).', 'not_member');
  end if;
  if p_mid is null or p_mid !~ '^[0-9a-f]{16}$' then perform public.playground_fail('Bad message id.', 'bad_id'); end if;
  if exists (select 1 from public.playground_messages where mid = p_mid) then
    -- A retry of a message that already arrived is fine; anything else is a clash.
    if exists (select 1 from public.playground_messages where mid = p_mid and uid = me and sig = p_sig) then
      return jsonb_build_object('mid', p_mid);
    end if;
    perform public.playground_fail('Message id already used.', 'bad_id');
  end if;
  perform public.playground_check_body(p_body);
  perform public.playground_check_sig(p_signed_at, p_sig);
  insert into public.playground_day (day) values (today) on conflict (day) do nothing;
  select posted into n from public.playground_day where day = today for update;
  if n >= lim then
    perform public.playground_fail(format('Today''s limit of %s messages is reached. The room resets at midnight.', lim), 'cap_reached');
  end if;
  update public.playground_day set posted = posted + 1 where day = today;
  insert into public.playground_messages (mid, uid, version, body, signed_at, sig) values (p_mid, me, 1, p_body, p_signed_at, p_sig);
  update public.playground_settings set rev = rev + 1 where id;
  return jsonb_build_object('mid', p_mid);
end $$;

-- Edit (or, with p_deleted, delete) your own message. p_version must be the next version.
create or replace function public.playground_edit(p_mid text, p_version int, p_body text, p_signed_at bigint, p_sig text, p_deleted boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  msg public.playground_messages;
begin
  perform public.playground_begin();
  select * into msg from public.playground_messages where mid = p_mid;
  if not found then perform public.playground_fail('That message no longer exists.', 'gone'); end if;
  if msg.uid is distinct from me then perform public.playground_fail('Only the sender can change this message.', 'not_yours'); end if;
  if msg.deleted then perform public.playground_fail('That message was deleted.', 'gone'); end if;
  if p_version is distinct from msg.version + 1 then perform public.playground_fail('Someone changed this message meanwhile. Reload and try again.', 'stale'); end if;
  if not coalesce(p_deleted, false) then perform public.playground_check_body(p_body); end if;
  perform public.playground_check_sig(p_signed_at, p_sig);
  update public.playground_messages
     set version = p_version, body = case when p_deleted then '' else p_body end, deleted = coalesce(p_deleted, false),
         signed_at = p_signed_at, sig = p_sig, updated_at = now()
   where mid = p_mid;
  update public.playground_settings set rev = rev + 1 where id;
  return jsonb_build_object('mid', p_mid, 'version', p_version);
end $$;

-- ---- who may call what --------------------------------------------------------------------
-- Supabase lets the browser roles run new functions by default; take that back,
-- then allow exactly the four entry points.
revoke execute on function public.playground_today(), public.playground_wipe(), public.playground_begin(),
  public.playground_fail(text, text), public.playground_check_body(text), public.playground_check_sig(bigint, text),
  public.playground_state(bigint), public.playground_join(text, text, text), public.playground_post(text, text, bigint, text),
  public.playground_edit(text, int, text, bigint, text, boolean)
  from public, anon, authenticated;
grant execute on function public.playground_state(bigint) to anon, authenticated;
grant execute on function public.playground_join(text, text, text) to authenticated;
grant execute on function public.playground_post(text, text, bigint, text) to authenticated;
grant execute on function public.playground_edit(text, int, text, bigint, text, boolean) to authenticated;

select 'SiegeSeal Playground A is ready.' as status;
