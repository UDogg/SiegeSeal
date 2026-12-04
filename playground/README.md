# SiegeSeal Playground

One shared chat room for **five writers** (a teacher, two TAs and two LAs, say), which **anyone with the link can read**. It's built for recording a lecture before demoing SiegeSeal to a class. Both versions are free and served from GitHub Pages, and neither needs a GitHub token.

| | **Playground A** (`/playground-a/`) | **Playground B** (`/playground-b/`) |
|---|---|---|
| Where messages live | Your own free Supabase project | Free public Nostr relays |
| Setup | About 5 minutes, once (below) | None: it works as soon as Pages deploys |
| Five places, unique usernames | **Enforced by the server** | Applied by every reader's browser (earliest wins) |
| 100 messages a day | **Enforced by the server**, exact even if two people send at once | Applied by every reader's browser; extra messages are hidden, not refused |
| Only senders edit or delete their messages | **Enforced by the server**, and every version is signed | **Guaranteed by cryptography**: an edit has to be signed with the author's key |
| Read-only viewers | Yes | Yes |
| Midnight wipe (India time) | The database is emptied at 00:00 IST | The room is keyed by date, so a new day starts empty; relays delete old events if they support expiry |
| Can someone outside break the rules? | No: the only way in is the playground functions | Someone with their own Nostr tools could publish extra events. Nobody in the room would see them, but relays would still store them until midnight |
| Reliability | One project. On the free plan, Supabase pauses a project after a week without activity; open the dashboard and press *Restore* | Depends on volunteer relays. Three are used at once, so one being down doesn't matter |

In both, a message is signed in its author's browser, and every reader checks the signature: the ✓ next to a message means its author can't later deny writing it. Your place belongs to the browser you joined from. Clearing site data, or switching browser or device, means joining again under a new name, so all five should join from the device they'll record on.

## What isn't possible (for free, with no setup)

- **A hard, unbreakable limit with no setup at all.** GitHub Pages only serves files, so it can't refuse anything. Hard rules need a server you control, which is Playground A. Playground B gets as close as possible without one.
- **Using GitHub itself as the store without a token.** Gists and the repository need a token to write, GitHub revokes tokens that appear in public pages, and anyone who opened the page could take it.
- **Keeping out a determined outsider in B.** Anyone can write to a public relay. B makes such writes invisible in the room rather than impossible.

## Setting up Playground A (once, about 5 minutes)

1. **Create a project.** Sign in at [supabase.com](https://supabase.com/dashboard), choose *New project*, pick the free plan and a region near you, and wait for it to start (a minute or two).
2. **Allow anonymous sign-ins.** *Authentication → Sign In / Providers*: turn on **Allow anonymous sign-ins** and save. People get a session without an email or password; it only identifies their browser.
3. **Install the playground.** *SQL Editor → New query*: paste all of [`supabase-setup.sql`](supabase-setup.sql), press *Run*, and check it says `SiegeSeal Playground A is ready.`
4. **Turn on the automatic midnight wipe (recommended).** In a new query, paste and run [`supabase-nightly.sql`](supabase-nightly.sql). It schedules a job at 00:00 IST that empties the room and removes yesterday's anonymous sessions. Without it, the room is still wiped, but only when someone first opens the page after midnight.
5. **Connect the page.** *Project Settings → API Keys* (or the *Connect* button): copy the **Project URL** and the **publishable key** (`sb_publishable_…`; on older projects the **anon public** key, `eyJ…`). Put them in [`docs/playground-a/config.js`](../docs/playground-a/config.js), commit and push. Pages redeploys in a minute or so.

Never use the **secret** or **service_role** key: it bypasses every rule. The publishable key is designed to be public, because the playground's tables are closed to it and it can only call the four playground functions.

### Optional settings

Run these in the SQL editor whenever you like:

```sql
-- Require a join code (viewers still don't need one). Share it only with the five.
update public.playground_settings set join_code = 'owl-lantern-42' where id;
-- Back to no code:
update public.playground_settings set join_code = null where id;

-- Fewer places or messages (5 and 100 are the maximums):
update public.playground_settings set max_members = 3, max_messages = 50 where id;

-- Wipe right now, e.g. before a second take of the recording:
select public.playground_wipe();
```

The wipe time zone is `Asia/Kolkata`. To use another, set `time_zone` in `playground_settings` and change the schedule in `supabase-nightly.sql` to that zone's midnight in UTC.

### Checking your project

`tests/playground/supabase.test.mjs` runs every rule against a real project: five places, duplicate names, the sixth person, owner-only edits, exactly 100 messages under concurrent sends, and the midnight wipe. It joins five test users and posts, so run it well before the lecture, then empty the room with `select public.playground_wipe();` in the SQL editor.

```bash
SUPABASE_URL=https://abcdefghijklmnop.supabase.co SUPABASE_KEY=sb_publishable_... node tests/playground/supabase.test.mjs
```

Add `PG_URL` (the database connection string from *Connect*; needs `psql`) to include the checks that rewind the clock to test the midnight wipe. Those checks wipe the room themselves.

## Playground B: changing the room or relays

[`docs/playground-b/config.js`](../docs/playground-b/config.js) holds the room name and the relays. Change `ROOM` to any new random string to get a fresh room that nobody else knows about. To try other relays without editing anything, add `?relays=wss://one.example,wss://two.example` to the page link.

## Recording tips

- Have all five join a few minutes before you start recording. Places and the message count reset at midnight India time, so record and demo on the same day or expect to rejoin.
- Open a second window that hasn't joined to see exactly what viewers see.
- In A, if something gets stuck, reload: the room's state lives on the server.
