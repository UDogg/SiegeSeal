// SiegeSeal Playground: one shared room for up to five people, readable by
// anyone with the link. This module is the interface; where the messages live
// (Supabase for A, public Nostr relays for B) is a pluggable backend:
//
//   backend.info               { title, storage, rules: [..] }
//   backend.start(onState)     begin syncing; onState(state) on every change
//   backend.join(name, code)   take one of the five places
//   backend.post(body) / edit(mid, body) / remove(mid)
//
//   state = { ready, error, me, members: [{ username, me }], messages: [{ mid, username,
//             body, version, deleted, createdAt, updatedAt, mine, verified }], posted,
//             maxMembers, maxMessages, nextWipe, clockOffset, joinCodeRequired, note }

export const MAX_BODY = 500;

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "value") e.value = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false) continue;
    e.appendChild(typeof k === "string" || typeof k === "number" ? document.createTextNode(String(k)) : k);
  }
  return e;
}
const nowS = (offset = 0) => Math.floor(Date.now() / 1000) + offset;
const clock = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function countdown(seconds) {
  if (seconds <= 0) return "now";
  const hrs = Math.floor(seconds / 3600), min = Math.floor((seconds % 3600) / 60);
  return hrs ? `${hrs} h ${min} min` : min ? `${min} min` : `${seconds} s`;
}
// A stable colour per name, so people are easy to tell apart on screen.
function hue(name) {
  let x = 0;
  for (const c of name) x = (x * 31 + c.codePointAt(0)) >>> 0;
  return x % 360;
}
const avatar = (name) => h("span", { class: "pg-avatar", style: `--h:${hue(name)}`, "aria-hidden": "true" }, (name[0] || "?").toUpperCase());

export function mountPlayground(root, backend) {
  let S = { ready: false, members: [], messages: [], posted: 0, maxMembers: 5, maxMessages: 100, nextWipe: 0, clockOffset: 0 };
  let editing = null;      // mid being edited
  let joinOpen = false;
  let busy = false;
  let sendLater = null;    // a send pressed while another action was running
  let lastCount = 0;

  const status = h("span", { class: "sync", role: "status" }, "Connecting…");
  const who = h("div", { class: "me" });
  const stats = h("div", { class: "pg-stats" });
  const members = h("ul", { class: "pg-members" });
  const thread = h("ol", { class: "pg-thread", "aria-live": "polite", "aria-label": "Messages" });
  const footer = h("div", { class: "pg-footer" });
  const notice = h("div", {});

  root.replaceChildren(h("div", { class: "pg" },
    h("header", { class: "bar" },
      h("a", { class: "pg-home", href: "../", title: "Back to SiegeSeal" }, "← SiegeSeal"),
      h("span", { class: "room" }, backend.info.title),
      h("span", { class: "sync muted" }, backend.info.storage), status, who),
    h("div", { class: "pg-body" },
      h("aside", { class: "pg-side" },
        stats,
        h("h3", {}, "People"), members,
        h("div", { class: "pg-share" },
          h("p", { class: "small muted" }, "Anyone with the link can read along. Only the five members can write."),
          h("button", { class: "quiet small", onclick: (e) => copyLink(e.currentTarget) }, "Copy room link")),
        backend.info.other ? h("p", { class: "small pg-other" }, h("a", { href: backend.info.other.href }, `Try ${backend.info.other.label} →`)) : null,
        h("details", { class: "more small" }, h("summary", {}, "How this playground works"),
          h("ul", { class: "small" }, backend.info.rules.map((r) => h("li", {}, r))))),
      h("main", { class: "pg-main" }, notice, thread, footer))));

  async function copyLink(btn) {
    const link = location.origin + location.pathname + location.search;
    try { await navigator.clipboard.writeText(link); btn.textContent = "Copied"; setTimeout(() => (btn.textContent = "Copy room link"), 1200); }
    catch { prompt("Copy this link:", link); }
  }
  const fail = (e) => { notice.replaceChildren(h("p", { class: "notice bad", role: "alert" }, e.message || String(e))); setTimeout(() => notice.replaceChildren(), 8000); };
  async function act(fn) {
    if (busy) return false;
    busy = true; renderFooter();
    try { await fn(); notice.replaceChildren(); return true; }
    catch (e) { fail(e); return false; }
    finally {
      busy = false; renderFooter();
      const later = sendLater; sendLater = null;
      if (later) later();
    }
  }

  // ---- rendering ---------------------------------------------------------------------
  function renderStats() {
    const left = S.nextWipe ? S.nextWipe - nowS(S.clockOffset) : 0;
    stats.replaceChildren(
      h("div", { class: "pg-stat" }, h("b", {}, `${S.members.length}/${S.maxMembers}`), " people"),
      h("div", { class: "pg-stat" + (S.posted >= S.maxMessages ? " full" : "") }, h("b", {}, `${S.posted}/${S.maxMessages}`), " messages today"),
      h("div", { class: "pg-stat" }, "Wipes at midnight (IST) · ", h("b", {}, S.nextWipe ? `in ${countdown(left)}` : "…")));
  }
  function renderMembers() {
    const slots = [];
    for (let i = 0; i < S.maxMembers; i++) {
      const m = S.members[i];
      slots.push(m ? h("li", { class: m.me ? "you" : "" }, avatar(m.username), h("span", {}, m.username), m.me ? h("span", { class: "small muted" }, " (you)") : null)
        : h("li", { class: "open" }, h("span", { class: "pg-avatar empty", "aria-hidden": "true" }), h("span", { class: "muted" }, "Open place")));
    }
    members.replaceChildren(...slots);
  }
  function renderWho() {
    who.replaceChildren(S.me ? h("span", {}, avatar(S.me), " ", h("b", {}, S.me)) : h("span", { class: "small muted" }, "Viewing read-only"));
  }
  function messageItem(m) {
    if (editing === m.mid) return editItem(m);
    return h("li", { class: "pg-msg" + (m.mine ? " mine" : "") + (m.deleted ? " deleted" : "") + (m.verified === false ? " bad" : ""), "data-mid": m.mid },
      avatar(m.username),
      h("div", { class: "pg-bubble" },
        h("div", { class: "pg-meta" }, h("b", {}, m.username), " ", h("span", { class: "muted" }, clock(m.createdAt)),
          m.version > 1 && !m.deleted ? h("span", { class: "pg-chip" }, `edited ${clock(m.updatedAt)}`) : null,
          m.verified === true ? h("span", { class: "pg-chip ok", title: "Signed with this person's key: they can't deny writing it" }, "✓ signed") : null,
          m.verified === false ? h("span", { class: "pg-chip bad", title: "The signature doesn't match the text" }, "✗ signature doesn't match") : null),
        m.deleted ? h("p", { class: "pg-text muted" }, h("i", {}, `${m.username} deleted this message.`)) : h("p", { class: "pg-text" }, m.body),
        m.mine && !m.deleted ? h("div", { class: "pg-actions" },
          h("button", { class: "quiet small", onclick: () => { editing = m.mid; renderThread(); thread.querySelector("textarea")?.focus(); } }, "Edit"),
          h("button", { class: "quiet small", onclick: () => { if (confirm("Delete this message? Everyone will see that you deleted it.")) act(() => backend.remove(m.mid)); } }, "Delete")) : null));
  }
  function editItem(m) {
    const text = h("textarea", { maxlength: MAX_BODY, rows: 2, "aria-label": "Edit message" }, m.body);
    const save = () => act(async () => { await backend.edit(m.mid, text.value); editing = null; renderThread(); });
    text.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save(); } if (e.key === "Escape") { editing = null; renderThread(); } });
    return h("li", { class: "pg-msg mine editing" }, avatar(m.username),
      h("div", { class: "pg-bubble" }, text,
        h("div", { class: "pg-actions" }, h("button", { class: "small", onclick: save }, "Save"),
          h("button", { class: "quiet small", onclick: () => { editing = null; renderThread(); } }, "Cancel"))));
  }
  function renderThread() {
    if (!S.ready) return;
    const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
    if (!S.messages.length) thread.replaceChildren(h("li", { class: "empty" }, S.error ? "" : "No messages yet today."));
    else thread.replaceChildren(...S.messages.map(messageItem));
    if (S.messages.length > lastCount && (atBottom || lastCount === 0)) thread.scrollTop = thread.scrollHeight;
    lastCount = S.messages.length;
  }
  // Keep what's being typed across re-renders.
  let joinName = "", joinCode = "";
  let compose = null;       // kept across renders so typing and focus survive syncs
  function renderFooter() {
    if (!S.ready) { footer.replaceChildren(); compose = null; return; }
    if (S.me) {
      const full = S.posted >= S.maxMessages;
      if (!compose || !footer.contains(compose.el)) {
        const text = h("textarea", { maxlength: MAX_BODY, rows: 2, "aria-label": "Message" });
        const btn = h("button", {}, "Send");
        const send = () => {
          const body = text.value.trim();
          if (!body) return;
          if (busy) { sendLater = send; return; }   // e.g. still joining: send when free
          act(async () => { await backend.post(body); text.value = ""; });
        };
        text.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });
        btn.addEventListener("click", send);
        compose = { el: h("div", { class: "pg-compose" }, text, btn), text, btn };
        footer.replaceChildren(compose.el);
        if (!editing) queueMicrotask(() => { if (document.activeElement === document.body || footer.contains(document.activeElement) || !document.activeElement) text.focus(); });
      }
      compose.text.disabled = full;
      compose.text.placeholder = full ? `Today's ${S.maxMessages} messages are used up. The room resets at midnight.` : `Message as ${S.me}… (Enter to send, Shift+Enter for a new line)`;
      compose.btn.disabled = busy || full;
      compose.btn.textContent = busy ? "Sending…" : "Send";
      return;
    }
    compose = null;
    const full = S.members.length >= S.maxMembers;
    if (!joinOpen) {
      footer.replaceChildren(h("div", { class: "pg-readonly" },
        h("span", { class: "muted" }, "You're reading along. "),
        full ? h("span", { class: "muted" }, "All five places are taken until midnight.")
          : h("button", { class: "small", onclick: () => { joinOpen = true; renderFooter(); footer.querySelector("input")?.focus(); } }, "I'm one of the five: join")));
      return;
    }
    const name = h("input", { type: "text", maxlength: 24, placeholder: "Choose a username", value: joinName, "aria-label": "Username", autocomplete: "off" });
    const code = S.joinCodeRequired ? h("input", { type: "text", placeholder: "Join code", value: joinCode, "aria-label": "Join code", autocomplete: "off" }) : null;
    const go = () => act(async () => { await backend.join(name.value.trim(), code?.value.trim()); joinOpen = false; });
    name.addEventListener("input", () => { joinName = name.value; });
    code?.addEventListener("input", () => { joinCode = code.value; });
    for (const el of [name, code]) el?.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    footer.replaceChildren(h("div", { class: "pg-join" },
      h("p", { class: "small muted" }, "Usernames are unique. Your browser keeps a private key that signs your messages; only you can edit or delete them."),
      h("div", { class: "row" }, name, code, h("button", { onclick: go, disabled: busy }, busy ? "Joining…" : "Join"),
        h("button", { class: "quiet", onclick: () => { joinOpen = false; renderFooter(); } }, "Cancel"))));
  }
  function render(next) {
    const changedFooter = !S.ready || next.me !== S.me || next.posted >= next.maxMessages !== S.posted >= S.maxMessages ||
      next.joinCodeRequired !== S.joinCodeRequired || (next.members.length >= next.maxMembers) !== (S.members.length >= S.maxMembers);
    S = next;
    status.textContent = S.error ? S.error : S.note || "Live";
    status.className = "sync" + (S.error ? " err" : "");
    renderStats(); renderMembers(); renderWho();
    const typing = thread.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA";
    if (!typing) renderThread();
    if (changedFooter) renderFooter();
  }

  setInterval(renderStats, 15000);
  backend.start(render);
}
