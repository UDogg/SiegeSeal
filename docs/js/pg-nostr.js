// Playground B backend: no server of our own and no setup. Messages are signed
// Nostr events (NIP-01) on free public relays; every browser applies the rules
// itself to what the relays return.
//
//   event kind 30078 ("app data", replaceable per author + d tag)
//     tags: ["d", "<room>:<day>:member"] or ["d", "<room>:<day>:msg:<mid>"],
//           ["t", "<room>:<day>"], ["expiration", "<next midnight IST>"]   (NIP-40)
//     content: {"name": ...}  or  {"mid", "v", "t0", "body", "deleted"}
//
// What that gives us:
//   - Only the author can edit or delete: an edit is a new event signed by the
//     same key, and relays keep the newest version per author + d tag. Nobody can
//     forge it, and every reader checks the Schnorr signature.
//   - The room resets at midnight India time: the day is part of the tag, so a new
//     day is an empty room, and relays that honour NIP-40 delete yesterday's events.
//   - Five places, unique names, 100 messages a day: decided identically by every
//     reader (earliest wins), but nothing stops someone with their own Nostr client
//     from publishing more. Those extras are simply not shown.

import { schnorr, sha256 } from "./vendor/noble-secp256k1.min.js";
import { toHex, fromHex, randomBytes } from "./protocol.js";

export const KIND = 30078;
const IST = 19800;                      // UTC+05:30, no daylight saving
const te = new TextEncoder();
const nowS = () => Math.floor(Date.now() / 1000);
export const dayOf = (t) => new Date((t + IST) * 1000).toISOString().slice(0, 10);
export const nextMidnight = (t) => (Math.floor((t + IST) / 86400) + 1) * 86400 - IST;
export const dayStart = (t) => nextMidnight(t) - 86400;

export function eventId(e) {
  return toHex(sha256(te.encode(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content]))));
}
export function signEvent(sk, { kind = KIND, tags, content, created_at = nowS() }) {
  const e = { pubkey: toHex(schnorr.getPublicKey(fromHex(sk))), created_at, kind, tags, content };
  e.id = eventId(e);
  e.sig = toHex(schnorr.sign(fromHex(e.id), fromHex(sk)));
  return e;
}
export function verifyEvent(e) {
  try {
    return typeof e.id === "string" && e.id === eventId(e) && schnorr.verify(fromHex(e.sig), fromHex(e.id), fromHex(e.pubkey));
  } catch { return false; }
}
const tag = (e, k) => e.tags.find((t) => Array.isArray(t) && t[0] === k)?.[1];

// ---- the rules, applied the same way by every reader --------------------------------------
// events: all valid events seen for today's tag. Returns members and messages.
export function applyRules(events, { topic, maxMembers = 5, maxMessages = 100, now = nowS(), me = null }) {
  const latest = new Map();          // pubkey + d -> newest event (what relays keep too)
  for (const e of events) {
    if (e.kind !== KIND || tag(e, "t") !== topic || e.created_at > now + 120) continue;
    const k = e.pubkey + "|" + tag(e, "d");
    const old = latest.get(k);
    if (!old || e.created_at > old.created_at || (e.created_at === old.created_at && e.id < old.id)) latest.set(k, e);
  }
  const parse = (e) => { try { const c = JSON.parse(e.content); return c && typeof c === "object" ? c : null; } catch { return null; } };
  const claims = [], posts = [];
  for (const e of latest.values()) {
    const d = tag(e, "d");
    const c = parse(e);
    if (!c) continue;
    if (d === topic + ":member") claims.push({ e, c });
    else if (d === `${topic}:msg:${c.mid}` && /^[0-9a-f]{16}$/.test(c.mid)) posts.push({ e, c });
  }
  // Earliest claim wins a name; the first five distinct names are the members.
  claims.sort((a, b) => a.e.created_at - b.e.created_at || (a.e.id < b.e.id ? -1 : 1));
  const members = [], names = new Set();
  for (const { e, c } of claims) {
    const name = cleanName(c.name);
    if (!name || names.has(name.toLowerCase()) || members.length >= maxMembers) continue;
    names.add(name.toLowerCase());
    members.push({ username: name, pub: e.pubkey, joinedAt: e.created_at, me: e.pubkey === me });
  }
  const byPub = new Map(members.map((m) => [m.pub, m]));
  // Messages from members only, ordered by when they were first sent; the first 100 count.
  const msgs = posts.filter(({ e, c }) => byPub.has(e.pubkey) && Number.isSafeInteger(c.t0) && c.t0 >= byPub.get(e.pubkey).joinedAt - 120)
    .sort((a, b) => a.c.t0 - b.c.t0 || (a.c.mid < b.c.mid ? -1 : 1))
    .slice(0, maxMessages)
    .map(({ e, c }) => ({
      mid: c.mid, username: byPub.get(e.pubkey).username, body: c.deleted ? "" : String(c.body ?? "").slice(0, 500),
      version: Number.isSafeInteger(c.v) && c.v > 0 ? c.v : 1, deleted: !!c.deleted, createdAt: c.t0, updatedAt: e.created_at,
      mine: e.pubkey === me, verified: true, event: e,
    }));
  return { members, messages: msgs };
}
export function cleanName(n) {
  const s = String(n ?? "").replace(/\s+/g, " ").trim();
  return s.length >= 1 && s.length <= 24 && /^[\p{L}\p{N} _.-]+$/u.test(s) ? s : "";
}

// ---- a tiny relay pool ---------------------------------------------------------------------
function relayPool(urls, { onEvent, onStatus }) {
  const relays = urls.map((url) => ({ url, ws: null, open: false, wait: 1000, pending: new Map() }));
  let filter = null;
  const SUB = "pg";
  function connect(r) {
    let ws;
    try { ws = new WebSocket(r.url); } catch { return retry(r); }
    r.ws = ws;
    ws.onopen = () => { r.open = true; r.wait = 1000; onStatus(); if (filter) ws.send(JSON.stringify(["REQ", SUB, filter])); };
    ws.onclose = () => { r.open = false; onStatus(); for (const [, p] of r.pending) p(false, "closed"); r.pending.clear(); retry(r); };
    ws.onerror = () => {};
    ws.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (!Array.isArray(msg)) return;
      if (msg[0] === "EVENT" && msg[1] === SUB && msg[2] && typeof msg[2] === "object") onEvent(msg[2], r.url);
      else if (msg[0] === "OK") { const p = r.pending.get(msg[1]); if (p) { r.pending.delete(msg[1]); p(!!msg[2], msg[3] || ""); } }
    };
  }
  function retry(r) { setTimeout(() => connect(r), r.wait); r.wait = Math.min(r.wait * 2, 30000); }
  relays.forEach(connect);
  return {
    subscribe(f) {
      filter = f;
      for (const r of relays) if (r.open) { r.ws.send(JSON.stringify(["CLOSE", SUB])); r.ws.send(JSON.stringify(["REQ", SUB, f])); }
    },
    // Resolves once one relay has stored the event; rejects if none does within 6 s.
    publish(e) {
      const open = relays.filter((r) => r.open);
      if (!open.length) return Promise.reject(new Error("Not connected to any relay yet. Check your connection and try again."));
      return new Promise((resolve, reject) => {
        let left = open.length, done = false;
        const reasons = [];
        const timer = setTimeout(() => { if (!done) { done = true; reject(new Error("No relay confirmed the message in time. Try again.")); } }, 6000);
        for (const r of open) {
          r.pending.set(e.id, (ok, why) => {
            if (done) return;
            if (ok) { done = true; clearTimeout(timer); resolve(); return; }
            reasons.push(why);
            if (--left === 0) { done = true; clearTimeout(timer); reject(new Error("The relays refused the message" + (reasons[0] ? `: ${reasons[0]}` : "."))); }
          });
          try { r.ws.send(JSON.stringify(["EVENT", e])); } catch { r.pending.get(e.id)?.(false, "send failed"); }
        }
      });
    },
    status: () => ({ open: relays.filter((r) => r.open).length, total: relays.length }),
  };
}

// ---- the backend ---------------------------------------------------------------------------
function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } }

export function nostrBackend({ room, relays, maxMembers = 5, maxMessages = 100 }) {
  const K = "siegeseal:playground-b:" + room;
  let sk = load(K + ":sk");
  if (!/^[0-9a-f]{64}$/.test(sk || "")) { sk = toHex(randomBytes(32)); save(K + ":sk", sk); }
  const pub = toHex(schnorr.getPublicKey(fromHex(sk)));
  let day = dayOf(nowS());
  let topic = `${room}:${day}`;
  let events = new Map();            // id -> event, today's only
  let view = { members: [], messages: [] };
  let onState = () => {};
  let loaded = false, queued = false;
  let lost = "";                     // set if a join lost a race

  const pool = relayPool(relays, {
    onEvent(e) {
      if (events.has(e.id) || !e || typeof e.id !== "string" || !Array.isArray(e.tags) || typeof e.content !== "string") return;
      if (!verifyEvent(e)) return;   // forged or altered: drop it
      events.set(e.id, e);
      emitSoon();
    },
    onStatus: () => emitSoon(),
  });
  const filter = () => ({ kinds: [KIND], "#t": [topic], since: dayStart(nowS()) - 300 });

  function emitSoon() { if (!queued) { queued = true; setTimeout(emit, 60); } }
  function emit() {
    queued = false;
    view = applyRules(events.values(), { topic, maxMembers, maxMessages, me: pub });
    const me = view.members.find((m) => m.me)?.username || null;
    const st = pool.status();
    onState({
      ready: loaded, me, members: view.members, messages: view.messages,
      posted: view.messages.length, maxMembers, maxMessages, nextWipe: nextMidnight(nowS()), clockOffset: 0,
      joinCodeRequired: false,
      error: !st.open ? "Connecting to relays…" : me ? "" : lost,
      note: `Live · ${st.open}/${st.total} relays`,
    });
  }
  // A new day is a new, empty room.
  setInterval(() => {
    const d = dayOf(nowS());
    if (d !== day) { day = d; topic = `${room}:${day}`; events = new Map(); pool.subscribe(filter()); emit(); }
  }, 5000);

  // An edit must be newer than the version it replaces, or relays keep the old one.
  async function publish(d, content, after = 0) {
    const e = signEvent(sk, { tags: [["d", d], ["t", topic], ["expiration", String(nextMidnight(nowS()))]], content: JSON.stringify(content), created_at: Math.max(nowS(), after + 1) });
    await pool.publish(e);
    events.set(e.id, e);
    emit();
    return e;
  }
  const meName = () => view.members.find((m) => m.me)?.username;
  function mine(mid) {
    const m = view.messages.find((x) => x.mid === mid);
    if (!m || !m.mine) throw new Error("You can only change your own messages.");
    return m;
  }

  return {
    info: {
      title: "Playground B",
      storage: "Shared on public Nostr relays",
      other: { label: "Playground A (server-checked)", href: "../playground-a/" },
      rules: [
        "No account and no server of our own: messages are signed Nostr events stored on free public relays.",
        "Only the author can edit or delete a message. That one is guaranteed by cryptography: an edit must be signed with the same key.",
        "Five places, unique usernames and 100 messages a day are applied by every reader's browser (earliest wins). Someone using their own Nostr tools could publish more, but nobody here would see it.",
        "The room starts empty at midnight India time; relays that support expiry delete the old messages.",
        "Public relays are run by volunteers and may be slow or drop messages. Your place is tied to this browser.",
      ],
    },
    start(cb) {
      onState = cb;
      pool.subscribe(filter());
      // Show the room after the relays have had a moment to send what they hold.
      setTimeout(() => { loaded = true; emit(); }, 1500);
    },
    async join(name) {
      const clean = cleanName(name);
      if (!clean) throw new Error("Usernames are 1 to 24 characters: letters, numbers, spaces, dots, dashes or underscores.");
      if (meName()) throw new Error(`You already joined as ${meName()}.`);
      lost = "";
      if (view.members.some((m) => m.username.toLowerCase() === clean.toLowerCase())) throw new Error(`The username "${clean}" is already taken. Pick another one.`);
      if (view.members.length >= maxMembers) throw new Error(`The playground is full: all ${maxMembers} places are taken until midnight.`);
      await publish(`${topic}:member`, { name: clean });
      // Someone may have claimed the same name or the last place a moment earlier;
      // the relays will have told us within a few seconds.
      setTimeout(() => { emit(); if (!meName()) { lost = "Someone else took that name or the last place at the same moment. Join again with another name."; emit(); } }, 3000);
    },
    async post(body) {
      if (!meName()) throw new Error("Join first.");
      if (view.messages.length >= maxMessages) throw new Error(`Today's limit of ${maxMessages} messages is reached. The room resets at midnight.`);
      if (body.length > 500) throw new Error("Keep messages under 500 characters.");
      const mid = toHex(randomBytes(8));
      await publish(`${topic}:msg:${mid}`, { mid, v: 1, t0: nowS(), body, deleted: false });
    },
    async edit(mid, body) {
      const m = mine(mid);
      body = body.trim();
      if (!body) throw new Error("Write something first.");
      if (body === m.body) return;
      await publish(`${topic}:msg:${mid}`, { mid, v: m.version + 1, t0: m.createdAt, body, deleted: false }, m.updatedAt);
    },
    async remove(mid) {
      const m = mine(mid);
      await publish(`${topic}:msg:${mid}`, { mid, v: m.version + 1, t0: m.createdAt, body: "", deleted: true }, m.updatedAt);
    },
  };
}
