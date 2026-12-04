-- SiegeSeal Playground A, optional step 2: wipe the room at midnight even if
-- nobody opens it. (Without this, the room still resets: the first visit after
-- midnight wipes it. This just makes sure the data is actually deleted on time.)
--
-- Run once in Supabase → SQL Editor. If it says pg_cron is not available,
-- turn it on under Database → Extensions → pg_cron, then run this again.
--
-- 18:30 UTC is midnight in India (Asia/Kolkata). For another time zone, change
-- the schedule to that zone's midnight in UTC, and update time_zone:
--   update public.playground_settings set time_zone = 'Europe/London' where id;

create extension if not exists pg_cron;

-- Also forgets the anonymous sign-ins nobody has used for a day.
create or replace function public.playground_nightly() returns void
language plpgsql security definer set search_path = public as $$
begin
  perform pg_advisory_xact_lock(hashtext('siegeseal-playground'));
  perform public.playground_wipe();
  delete from auth.users u
   where u.is_anonymous
     and u.created_at < now() - interval '1 day'
     and not exists (select 1 from auth.sessions s where s.user_id = u.id and coalesce(s.updated_at, s.created_at) > now() - interval '1 day');
end $$;
revoke execute on function public.playground_nightly() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'siegeseal-playground-midnight';
select cron.schedule('siegeseal-playground-midnight', '30 18 * * *', 'select public.playground_nightly()');

select 'Nightly wipe scheduled.' as status;
