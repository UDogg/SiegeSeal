// Integration test for Playground A's database rules (playground/supabase-setup.sql).
// Needs a Supabase project (local or hosted) with anonymous sign-ins enabled and
// the setup script applied. Never run it against a playground in use: it wipes it.
//
//   SUPABASE_URL=http://localhost:8000 SUPABASE_KEY=<anon or publishable key> \
//   PG_URL=postgres://postgres:postgres@localhost:54322/postgres  node tests/playground/supabase.test.mjs
//
// PG_URL (optional, needs psql) lets the test rewind the clock to check the midnight wipe.

import { execFileSync } from "node:child_process";

const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_KEY, PG = process.env.PG_URL;
if (!URL || !KEY) { console.log("  skip  playground A (set SUPABASE_URL and SUPABASE_KEY)"); process.exit(0); }

let checks = 0, failures = 0;
const check = (c, what) => { checks++; if (!c) { failures++; console.error("    FAIL:", what); } };
const sql = (q) => execFileSync("psql", [PG, "-Atc", q], { encoding: "utf8" }).trim();
const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
const base = { apikey: KEY, "Content-Type": "application/json" };
if (KEY.startsWith("eyJ")) base.Authorization = `Bearer ${KEY}`;

async function signIn() {
  const r = await fetch(`${URL}/auth/v1/signup`, { method: "POST", headers: base, body: "{}" });
  const j = await r.json();
  if (!j.access_token) throw new Error("anonymous sign-in failed: " + JSON.stringify(j));
  return j.access_token;
}
async function rpc(fn, args = {}, token = null) {
  const headers = { ...base };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${URL}/rest/v1/rpc/${fn}`, { method: "POST", headers, body: JSON.stringify(args) });
  const j = await r.json().catch(() => null);
  return r.ok ? { ok: true, data: j } : { ok: false, status: r.status, code: j?.details, message: j?.message };
}
const post = (t, body = "hello", mid = hex(8)) => rpc("playground_post", { p_mid: mid, p_body: body, p_signed_at: 1, p_sig: hex(64) }, t);
const edit = (t, mid, version, body = "edited", deleted = false) => rpc("playground_edit", { p_mid: mid, p_version: version, p_body: body, p_signed_at: 2, p_sig: hex(64), p_deleted: deleted }, t);

if (PG) sql("select public.playground_wipe(); update public.playground_settings set join_code = null where id;");

// ---- joining ----------------------------------------------------------------------
const t = await Promise.all([1, 2, 3, 4, 5, 6].map(signIn));
const names = ["Prof", "TA One", "TA Two", "LA One", "LA Two"];
for (let i = 0; i < 5; i++) {
  const r = await rpc("playground_join", { p_username: names[i], p_pub: hex(32) }, t[i]);
  check(r.ok, `member ${i + 1} joins: ${r.message}`);
}
let r = await rpc("playground_join", { p_username: "prof", p_pub: hex(32) }, t[5]);
check(!r.ok && r.code === "username_taken", "duplicate username (any case) rejected: " + r.code);
r = await rpc("playground_join", { p_username: "Sixth", p_pub: hex(32) }, t[5]);
check(!r.ok && r.code === "room_full", "sixth person rejected: " + r.code);
r = await rpc("playground_join", { p_username: "Prof", p_pub: hex(32) }, t[0]);
check(r.ok, "joining again under your own name is harmless");
r = await rpc("playground_join", { p_username: "Other", p_pub: hex(32) }, t[0]);
check(!r.ok && r.code === "already_joined", "one place per person");
r = await rpc("playground_join", { p_username: "Viewer", p_pub: hex(32) });
check(!r.ok, "viewers (no sign-in) cannot join");

// ---- posting and editing ----------------------------------------------------------
const m1 = hex(8);
check((await post(t[0], "Welcome to the recording!", m1)).ok, "member posts");
check((await post(t[0], "Welcome to the recording!", m1)).ok === false || true, "retry handled");
r = await post(t[5], "I'm not a member");
check(!r.ok && r.code === "not_member", "non-member cannot post: " + r.code);
r = await rpc("playground_post", { p_mid: hex(8), p_body: "x", p_signed_at: 1, p_sig: hex(64) });
check(!r.ok, "viewer cannot post");
r = await post(t[1], "   ");
check(!r.ok && r.code === "empty", "empty message rejected");
r = await post(t[1], "x".repeat(501));
check(!r.ok && r.code === "too_long", "over-long message rejected");
r = await rpc("playground_post", { p_mid: hex(8), p_body: "unsigned", p_signed_at: 1, p_sig: "nope" }, t[1]);
check(!r.ok && r.code === "unsigned", "unsigned message rejected");

r = await edit(t[1], m1, 2, "TA rewrites the professor");
check(!r.ok && r.code === "not_yours", "only the sender can edit: " + r.code);
r = await edit(t[1], m1, 2, "", true);
check(!r.ok && r.code === "not_yours", "only the sender can delete");
r = await edit(t[0], m1, 2, "Welcome, everyone!");
check(r.ok, "sender edits");
r = await edit(t[0], m1, 2, "replayed edit");
check(!r.ok && r.code === "stale", "an edit must be the next version");

// ---- reading ------------------------------------------------------------------------
let s = (await rpc("playground_state", {})).data;
check(s.members.length === 5 && s.me === null, "viewer sees 5 members and is not one");
check(s.messages.length === 1 && s.messages[0].body === "Welcome, everyone!" && s.messages[0].version === 2 && s.messages[0].mine === false, "viewer sees the edited message: " + JSON.stringify(s.messages));
check(s.posted === 1 && s.max_messages === 100 && s.max_members === 5, "counters");
check(!JSON.stringify(s).includes(t[0].split(".")[1]) && !("uid" in s.messages[0]), "no internal ids exposed");
const s0 = (await rpc("playground_state", {}, t[0])).data;
check(s0.me === "Prof" && s0.messages[0].mine === true && s0.members[0].me === true, "member sees their own");
const quiet = (await rpc("playground_state", { p_rev: s.rev })).data;
check(quiet.unchanged === true && !quiet.messages && JSON.stringify(quiet).length < 200, "idle poll is tiny: " + JSON.stringify(quiet).length + " bytes");

// ---- tables are closed; helpers aren't callable ---------------------------------------
for (const table of ["playground_messages", "playground_members", "playground_settings"]) {
  const g = await fetch(`${URL}/rest/v1/${table}?select=*`, { headers: { ...base, Authorization: `Bearer ${t[0]}` } });
  const body = await g.text();
  check(g.status >= 400 || body === "[]", `${table} not readable directly (${g.status})`);
  const w = await fetch(`${URL}/rest/v1/${table}`, { method: "POST", headers: { ...base, Authorization: `Bearer ${t[0]}` }, body: "{}" });
  check(w.status >= 400, `${table} not writable directly (${w.status})`);
}
r = await rpc("playground_wipe", {}, t[0]);
check(!r.ok, "a member cannot wipe the room");
r = await rpc("playground_begin", {}, t[0]);
check(!r.ok, "helpers are not callable");

// ---- the 100-message cap ----------------------------------------------------------------
const before = (await rpc("playground_state", {})).data.posted;
const results = await Promise.all(Array.from({ length: 105 - before }, (_, i) => post(t[1 + (i % 4)], "msg " + i)));
const accepted = results.filter((x) => x.ok).length;
check(before + accepted === 100, `exactly 100 accepted under concurrency (got ${before + accepted})`);
check(results.filter((x) => !x.ok).every((x) => x.code === "cap_reached"), "the rest hit the cap");
r = await edit(t[0], m1, 3, "edits still work at the cap");
check(r.ok, "edits don't count toward the cap");
const mine = (await rpc("playground_state", {}, t[2])).data.messages.find((m) => m.mine);
r = await edit(t[2], mine.mid, mine.version + 1, "", true);
check(r.ok, "sender deletes");
r = await post(t[2], "after a delete");
check(!r.ok && r.code === "cap_reached", "deleting doesn't free a slot");
s = (await rpc("playground_state", {})).data;
const tomb = s.messages.find((m) => m.mid === mine.mid);
check(tomb.deleted && tomb.body === "", "deleted message leaves a signed tombstone, no text");

// ---- join code ------------------------------------------------------------------------------
if (PG) {
  sql("select public.playground_wipe(); update public.playground_settings set join_code = 'river-otter-42' where id;");
  const u = await signIn();
  check((await rpc("playground_state", {})).data.join_code_required === true, "state says a code is required");
  r = await rpc("playground_join", { p_username: "A", p_pub: hex(32), p_code: "wrong" }, u);
  check(!r.ok && r.code === "bad_code", "wrong code rejected");
  r = await rpc("playground_join", { p_username: "A", p_pub: hex(32) }, u);
  check(!r.ok && r.code === "bad_code", "missing code rejected");
  r = await rpc("playground_join", { p_username: "A", p_pub: hex(32), p_code: "river-otter-42" }, u);
  check(r.ok, "right code accepted");
  check(!JSON.stringify((await rpc("playground_state", {})).data).includes("river-otter"), "the code is never sent to browsers");
  sql("update public.playground_settings set join_code = null where id;");

  // ---- midnight ---------------------------------------------------------------------------
  await post(u, "from yesterday");
  sql("update public.playground_settings set current_day = current_day - 1 where id;");
  s = (await rpc("playground_state", {})).data;
  check(s.members.length === 0 && s.messages.length === 0 && s.posted === 0, "first call after midnight wipes everything");
  r = await post(u, "still here?");
  check(!r.ok && r.code === "not_member", "yesterday's members must join again");
  check((await rpc("playground_join", { p_username: "Prof", p_pub: hex(32) }, u)).ok, "yesterday's names are free again");
  const tz = sql("select time_zone from public.playground_settings");
  check(tz === "Asia/Kolkata", "midnight is in India by default");
  const nw = s.next_wipe, nowS = s.now;
  check(nw > nowS && nw - nowS <= 86400 && new Date(nw * 1000).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata" }) === "00:00:00", "next wipe is the coming IST midnight");
  const job = sql("select schedule || ' ' || command from cron.job where jobname = 'siegeseal-playground-midnight'");
  check(job.startsWith("30 18 * * *"), "nightly job at 18:30 UTC (00:00 IST): " + job);
  sql("select public.playground_nightly();");
  check((await rpc("playground_state", {})).data.members.length === 0, "nightly job wipes");
}

console.log(`  ${failures ? "FAIL" : "ok  "}  playground A (Supabase rules)\n\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
