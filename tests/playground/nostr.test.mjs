// Tests for Playground B (docs/js/pg-nostr.js): Nostr event signing and the
// room rules every browser applies to what the relays return.
//
//   node tests/playground/nostr.test.mjs

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const N = await import(join(root, "docs/js/pg-nostr.js"));
const { toHex, randomBytes } = await import(join(root, "docs/js/protocol.js"));

let checks = 0, failures = 0;
function check(cond, what) {
  checks++;
  if (!cond) { failures++; console.error("    FAIL:", what); }
}

// ---- events -------------------------------------------------------------------------
const key = () => toHex(randomBytes(32));
const T0 = 1764800000;                       // a fixed "now"
const topic = "room:" + N.dayOf(T0);
const ev = (sk, d, content, at) => N.signEvent(sk, {
  tags: [["d", d], ["t", topic], ["expiration", String(N.nextMidnight(at))]], content: JSON.stringify(content), created_at: at,
});
const e1 = ev(key(), topic + ":member", { name: "Ana" }, T0);
check(N.verifyEvent(e1), "a signed event verifies");
check(/^[0-9a-f]{64}$/.test(e1.id) && /^[0-9a-f]{128}$/.test(e1.sig), "id and sig are hex");
check(!N.verifyEvent({ ...e1, content: '{"name":"Eve"}' }), "changed content fails");
check(!N.verifyEvent({ ...e1, created_at: e1.created_at + 1 }), "changed time fails");
check(!N.verifyEvent({ ...e1, sig: e1.sig.replace(/^./, (c) => (c === "0" ? "1" : "0")) }), "changed signature fails");
// A known NIP-01 id: sha256 of the canonical array.
check(N.eventId({ pubkey: "a".repeat(64), created_at: 1, kind: 1, tags: [], content: "" }) ===
  toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`[0,"${"a".repeat(64)}",1,1,[],""]`)))), "event id is NIP-01");

// ---- days in India time ----------------------------------------------------------------
const ist = (s) => Math.floor(Date.parse(s) / 1000);
check(N.dayOf(ist("2026-12-04T18:29:59Z")) === "2026-12-04", "23:59:59 IST is still today");
check(N.dayOf(ist("2026-12-04T18:30:00Z")) === "2026-12-05", "00:00 IST is tomorrow");
check(N.nextMidnight(ist("2026-12-04T10:00:00Z")) === ist("2026-12-04T18:30:00Z"), "next midnight is 18:30 UTC");
check(N.dayStart(ist("2026-12-04T10:00:00Z")) === ist("2026-12-03T18:30:00Z"), "day starts at 18:30 UTC the day before");

// ---- the rules ----------------------------------------------------------------------------
const people = Array.from({ length: 7 }, key);
const events = [];
const names = ["Teacher", "TA one", "TA two", "LA one", "LA two", "Late", "Later"];
people.forEach((sk, i) => events.push(ev(sk, topic + ":member", { name: names[i] }, T0 + i)));
const pubOf = (sk) => N.signEvent(sk, { tags: [], content: "" }).pubkey;
let mid = 0;
const nextMid = () => (++mid).toString(16).padStart(16, "0");
const post = (sk, body, at, extra = {}) => { const m = nextMid(); events.push(ev(sk, `${topic}:msg:${m}`, { mid: m, v: 1, t0: at, body, deleted: false, ...extra }, at)); return m; };
const rules = (opts = {}) => N.applyRules(events, { topic, now: T0 + 10000, me: pubOf(people[0]), ...opts });

let r = rules();
check(r.members.length === 5, "only five members");
check(r.members.map((m) => m.username).join() === names.slice(0, 5).join(), "the first five claims win");
check(r.members[0].me && !r.members[1].me, "me is marked");

// A duplicate name, even with different case, loses to the earlier claim.
const copycat = key();
events.push(ev(copycat, topic + ":member", { name: "teacher" }, T0 + 1));
r = rules();
check(!r.members.some((m) => m.pub === pubOf(copycat)), "a taken name (any case) is refused");
check(N.cleanName("  a   b ") === "a b" && N.cleanName("") === "" && N.cleanName("x".repeat(25)) === "" && N.cleanName("<b>") === "", "names are cleaned and checked");

// Messages
const m1 = post(people[0], "hello", T0 + 100);
const m2 = post(people[1], "hi", T0 + 101);
post(people[5], "I'm the sixth person", T0 + 102);
r = rules();
check(r.messages.length === 2, "messages from non-members are not shown");
check(r.messages[0].mid === m1 && r.messages[0].mine && !r.messages[1].mine, "order and ownership");

// Edits: only the newest version by the same author counts.
events.push(ev(people[0], `${topic}:msg:${m1}`, { mid: m1, v: 2, t0: T0 + 100, body: "hello (edited)", deleted: false }, T0 + 200));
r = rules();
check(r.messages[0].body === "hello (edited)" && r.messages[0].version === 2 && r.messages.length === 2, "an edit replaces the old version");
// Someone else publishing under the same d tag is a different (author, d) pair: it can't replace it.
events.push(ev(people[2], `${topic}:msg:${m1}`, { mid: m1, v: 3, t0: T0 + 100, body: "forged edit", deleted: false }, T0 + 300));
r = rules();
check(r.messages.find((m) => m.mid === m1 && m.username === "Teacher").body === "hello (edited)", "another member can't edit your message");
// Delete
events.push(ev(people[1], `${topic}:msg:${m2}`, { mid: m2, v: 2, t0: T0 + 101, body: "", deleted: true }, T0 + 400));
r = rules();
check(r.messages.find((m) => m.mid === m2).deleted, "a delete leaves a tombstone");

// The 100-message cap: the first 100 by send time count, edits don't add more.
const fresh = r.messages.length;
for (let i = 0; i < 120; i++) post(people[i % 5], "msg " + i, T0 + 1000 + i);
r = rules();
check(r.messages.length === 100, "only 100 messages a day");
check(r.messages.at(-1).body === "msg " + (99 - fresh), "the earliest 100 win");

// Future-dated events and other rooms are ignored.
const other = N.signEvent(people[0], { tags: [["d", "x:member"], ["t", "room:1999-01-01"]], content: '{"name":"Old"}', created_at: T0 });
const future = ev(key(), topic + ":member", { name: "Future" }, T0 + 99999);
const small = N.applyRules([...events.slice(0, 3), other, future], { topic, now: T0 + 10000 });
check(small.members.length === 3, "events for other days or from the future are ignored");

// A message backdated to before its author joined doesn't count.
const sneaky = N.applyRules([events[0], ev(people[0], `${topic}:msg:${"f".repeat(16)}`, { mid: "f".repeat(16), v: 1, t0: T0 - 5000, body: "early", deleted: false }, T0 + 5)], { topic, now: T0 + 10000 });
check(sneaky.messages.length === 0, "messages dated before joining are ignored");

console.log(failures ? `FAIL  playground B (Nostr rules) ${failures}/${checks} checks failed` : `ok    playground B (Nostr rules) ${checks}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
