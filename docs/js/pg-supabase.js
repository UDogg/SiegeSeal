// Playground A backend: a free Supabase project enforces every rule on the server
// (five places, unique names, 100 messages a day, owners-only edits, the
// midnight wipe). The browser talks to it with plain fetch, no SDK:
//
//   POST /auth/v1/signup {}                       anonymous sign-in (only when joining)
//   POST /auth/v1/token?grant_type=refresh_token  keep that session alive
//   POST /rest/v1/rpc/playground_<fn>             the functions in playground/supabase-setup.sql
//
// The server already decides who may do what. Signatures are added on top so
// every message carries proof of its author that doesn't depend on trusting
// the server: each reader checks them against the key the member joined with.

import { toHex, randomBytes, generateSeed, publicKeyFromSeed, signBytes, verifyBytes } from "./protocol.js";

const te = new TextEncoder();
export const TAG = "SIEGESEAL/PLAYGROUND/v1";
export const signedText = (m) => TAG + "\n" + JSON.stringify([m.mid, m.version, m.username, m.signed_at, m.deleted ? 1 : 0, m.body]);

function load(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function save(key, v) { try { v === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(v)); } catch { /* private mode: lasts for this tab */ } }

export function supabaseBackend({ url, key, store = "siegeseal:playground-a:" + url }) {
  const base = url.replace(/\/+$/, "");
  const K_SESSION = store + ":session", K_SEED = store + ":seed";
  let session = load(K_SESSION);       // { access_token, refresh_token, expires_at }
  let seed = load(K_SEED);
  let onState = () => {};
  let rev = null, raw = null, timer = null, offset = 0, error = "", polling = false, meta = {};
  const verified = new Map();          // mid:version:sig -> boolean

  const nowS = () => Math.floor(Date.now() / 1000);
  const headers = (token) => ({
    "content-type": "application/json",
    apikey: key,
    // Legacy anon keys are JWTs and must also go in Authorization; the newer sb_publishable_ keys must not.
    ...(token ? { authorization: "Bearer " + token } : key.startsWith("eyJ") ? { authorization: "Bearer " + key } : {}),
  });

  async function call(path, body, token) {
    let res;
    try { res = await fetch(base + path, { method: "POST", headers: headers(token), body: JSON.stringify(body ?? {}) }); }
    catch { throw Object.assign(new Error("Can't reach the playground server. Check your connection."), { code: "offline" }); }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) {
      const msg = data?.message || data?.msg || data?.error_description || data?.error || `Server error ${res.status}`;
      const err = new Error(friendly(msg, res.status));
      err.code = data?.details || data?.error_code || data?.code || String(res.status);
      err.status = res.status;
      throw err;
    }
    return data;
  }
  function friendly(msg, status) {
    if (/anonymous sign-?ins are disabled/i.test(msg)) return "The teacher still needs to turn on anonymous sign-ins in Supabase (Authentication → Sign In / Providers).";
    if (/could not find the function|schema cache/i.test(msg)) return "The playground tables aren't installed yet: run playground/supabase-setup.sql in the Supabase SQL editor.";
    if (status === 429) return "Too many requests. Wait a moment and try again.";
    return msg;
  }

  // ---- session ------------------------------------------------------------------------
  function keep(s) {
    session = s ? { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at || nowS() + (s.expires_in || 3600) } : null;
    save(K_SESSION, session);
  }
  async function token({ create = false } = {}) {
    if (session && session.expires_at - 60 > nowS()) return session.access_token;
    if (session) {
      try { keep(await call("/auth/v1/token?grant_type=refresh_token", { refresh_token: session.refresh_token })); return session.access_token; }
      catch (e) { if (e.code === "offline") throw e; keep(null); }   // expired or removed by the nightly clean-up
    }
    if (!create) return null;
    keep(await call("/auth/v1/signup", {}));
    return session.access_token;
  }
  const rpc = async (fn, args, opts) => call("/rest/v1/rpc/playground_" + fn, args, await token(opts));

  // ---- reading --------------------------------------------------------------------------
  function check(m, pub) {
    const id = `${m.mid}:${m.version}:${m.sig}`;
    if (!verified.has(id)) {
      if (verified.size > 2000) verified.clear();
      verified.set(id, !!pub && verifyBytes(pub, te.encode(signedText(m)), m.sig));
    }
    return verified.get(id);
  }
  function emit() {
    if (!raw) { onState({ ready: false, members: [], messages: [], error }); return; }
    const pubs = new Map(raw.members.map((m) => [m.username, m.pub]));
    onState({
      ready: true, error, me: meta.me || null, note: "Live · checked by the server",
      members: raw.members.map((m) => ({ username: m.username, me: !!m.me })),
      messages: raw.messages.map((m) => ({
        mid: m.mid, username: m.username, body: m.body, version: m.version, deleted: m.deleted,
        createdAt: m.created_at, updatedAt: m.updated_at, mine: !!m.mine, verified: check(m, pubs.get(m.username)),
      })),
      posted: raw.posted, maxMembers: raw.max_members, maxMessages: raw.max_messages,
      nextWipe: meta.next_wipe, clockOffset: offset, joinCodeRequired: raw.join_code_required,
    });
  }
  async function refresh(force = false) {
    if (polling) return;
    polling = true;
    let again = false;
    try {
      const t = await token();
      const s = await call("/rest/v1/rpc/playground_state", { p_rev: force || !raw ? null : rev }, t);
      offset = s.now - nowS();
      const meChanged = raw && (s.me || null) !== (meta.me || null);
      meta = { me: s.me, next_wipe: s.next_wipe };
      if (s.unchanged && !meChanged) { if (error) { error = ""; emit(); } return; }
      if (s.unchanged) { again = true; return; }   // signed in or out elsewhere: fetch everything
      raw = s; rev = s.rev; error = "";
      emit();
    } catch (e) {
      error = e.message;
      emit();
    } finally { polling = false; }
    if (again) await refresh(true);
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async () => { await refresh(); schedule(); }, document.hidden ? 15000 : 3000);
  }

  // ---- writing ----------------------------------------------------------------------------
  function sign(m) {
    return signBytes(seed, te.encode(signedText(m)));
  }
  function mine(mid) {
    const m = raw?.messages.find((x) => x.mid === mid);
    if (!m || !m.mine) throw new Error("You can only change your own messages.");
    return m;
  }
  async function after(fn) {
    try { return await fn(); }
    finally { await refresh(true); }
  }

  return {
    info: {
      title: "Playground A",
      storage: "Saved on Supabase",
      other: { label: "Playground B (no setup)", href: "../playground-b/" },
      rules: [
        "Up to five people can join, each with a unique username. Everyone else with the link reads along.",
        "100 messages a day for the whole room. Edits don't count; deleting doesn't give one back.",
        "Only the person who wrote a message can edit or delete it. The server enforces this, and every version is signed in the author's browser.",
        "Everything (messages, usernames, places) is wiped at midnight India time.",
        "Your place is tied to this browser. Clearing site data or switching browsers means joining again with a new name.",
      ],
    },
    start(cb) {
      onState = cb;
      refresh(true).then(schedule);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) { refresh(); schedule(); } });
    },
    async join(name, code) {
      if (!name) throw new Error("Choose a username first.");
      if (!seed) { seed = generateSeed(); save(K_SEED, seed); }
      await after(() => rpc("join", { p_username: name, p_pub: publicKeyFromSeed(seed), p_code: code || null }, { create: true }));
    },
    async post(body) {
      if (!meta.me || !seed) throw new Error("Join first.");
      const m = { mid: toHex(randomBytes(8)), version: 1, username: meta.me, signed_at: nowS() + offset, deleted: false, body };
      await after(() => rpc("post", { p_mid: m.mid, p_body: body, p_signed_at: m.signed_at, p_sig: sign(m) }));
    },
    async edit(mid, body) {
      const old = mine(mid);
      body = body.trim();
      if (body === old.body) return;
      const m = { mid, version: old.version + 1, username: meta.me, signed_at: nowS() + offset, deleted: false, body };
      await after(() => rpc("edit", { p_mid: mid, p_version: m.version, p_body: body, p_signed_at: m.signed_at, p_sig: sign(m), p_deleted: false }));
    },
    async remove(mid) {
      const old = mine(mid);
      const m = { mid, version: old.version + 1, username: meta.me, signed_at: nowS() + offset, deleted: true, body: "" };
      await after(() => rpc("edit", { p_mid: mid, p_version: m.version, p_body: "", p_signed_at: m.signed_at, p_sig: sign(m), p_deleted: true }));
    },
  };
}
