// The "post office": one shared JSON document that every client reads and writes.
//
// It is deliberately untrusted. Anyone with the link can rewrite it, exactly
// like the city of Vharos standing on the road. The protocol never relies on
// the store being honest; it only needs the store to carry bytes.
//
// Every store carries one kind of document, described by a schema:
//   { file, prefix, newDoc(title), normalize(doc), compact(doc), what }
// ROOM is the classroom messaging room; records.js defines the CRUD board.
//
// Three backends share one interface:
//   pull()      -> the latest document, or null if nothing changed since the last pull/update
//   update(fn)  -> read fresh, apply fn(doc), trim, write back (serialised per client)
//
// Not meant to scale: last writer wins. A message lost in a write race never
// gets a signed receipt, which the sender sees, as the protocol intends.

import { LS } from "./storage.js";

export const FILE = "siegeseal-room.json";

// Chats last 24 hours: letters, receipts and held couriers older than that are
// dropped on the next write, and nothing younger is. The caps are only a safety
// net so the document every client downloads can't grow without bound.
export const RETENTION = 24 * 3600;
export const LIMITS = { road: 300, delivered: 2000, receipts: 2000, seals: 80, treaties: 40 };

// How long a sealed letter stays valid. A day lets students reply whenever
// they're back; ten minutes lets one lesson show the city holding a courier.
export const DEADLINES = { day: 24 * 3600, lesson: 600 };

export function newRoom(title, { freshness = DEADLINES.day } = {}) {
  return {
    app: "siegeseal-classroom",
    v: 1,
    title: title || "The Siege of Vharos",
    created: Math.floor(Date.now() / 1000),
    policy: { freshness, skew: 120 },
    seals: [],
    checkpoint: false,
    road: [],
    delivered: [],
    receipts: [],
    treaties: [],
  };
}

// The store can be edited by anyone, so never trust its shape.
export function normalize(doc) {
  const d = doc && typeof doc === "object" && !Array.isArray(doc) ? doc : {};
  const arr = (x) => (Array.isArray(x) ? x.filter((i) => i && typeof i === "object" && !Array.isArray(i)) : []);
  return {
    ...d,
    title: typeof d.title === "string" ? d.title.slice(0, 120) : "The Siege of Vharos",
    policy: {
      freshness: Number.isFinite(d.policy?.freshness) && d.policy.freshness > 0 ? d.policy.freshness : DEADLINES.day,
      skew: Number.isFinite(d.policy?.skew) ? d.policy.skew : 120,
    },
    seals: arr(d.seals),
    checkpoint: !!d.checkpoint,
    road: arr(d.road),
    delivered: arr(d.delivered),
    receipts: arr(d.receipts),
    treaties: arr(d.treaties),
  };
}

// When each kind of entry was made. Entries without a usable time are kept
// (until the caps): the store is untrusted, so this is housekeeping, not security.
const STAMP = { road: (x) => x.sentAt, delivered: (x) => x.sentAt, receipts: (x) => x.at };

// Drop entries older than RETENTION, then the oldest beyond LIMITS. Applied on every write.
export function compact(doc, now = Math.floor(Date.now() / 1000)) {
  const cutoff = now - RETENTION;
  for (const [k, at] of Object.entries(STAMP)) doc[k] = doc[k].filter((x) => !(Number.isFinite(at(x)) && at(x) < cutoff));
  for (const [k, max] of Object.entries(LIMITS)) if (doc[k].length > max) doc[k] = doc[k].slice(-max);
  return doc;
}

export const ROOM = { file: FILE, prefix: "siegeseal:room:", newDoc: newRoom, normalize, compact, what: "a SiegeSeal room" };

function parse(raw, schema) {
  if (!raw || !raw.trim()) return schema.normalize(schema.newDoc());
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("The room's data is not valid JSON. Someone may have damaged it; start a new room.");
  }
  return schema.normalize(json);
}

class Serial {
  constructor() { this.chain = Promise.resolve(); }
  run(fn) {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => {});
    return p;
  }
}

// Shared logic: subclasses implement readRaw(conditional) -> string | null (unchanged)
// and writeRaw(string).
class Store {
  constructor(schema = ROOM) {
    this.schema = schema;
    this.raw = null; // exact text of the last version this client saw or wrote
    this.serial = new Serial();
  }
  pull() {
    return this.serial.run(async () => {
      const raw = await this.readRaw(true);
      if (raw === null || raw === this.raw) return null;
      this.raw = raw;
      return parse(raw, this.schema);
    });
  }
  update(fn) {
    return this.serial.run(async () => {
      const doc = parse(await this.readRaw(false), this.schema);
      fn(doc);
      const raw = JSON.stringify(this.schema.compact(doc));
      await this.writeRaw(raw);
      this.raw = raw; // our own write is not news on the next pull
      return doc;
    });
  }
}

// ---- this device only: localStorage, shared between tabs -------------------
export class LocalStore extends Store {
  constructor(id, schema = ROOM) {
    super(schema);
    this.id = id;
    this.key = schema.prefix + id;
    this.pollMs = 3000; // other tabs' writes also arrive instantly via the storage event
    this.label = "This computer only";
  }
  static create(title, schema = ROOM) {
    const id = Math.random().toString(36).slice(2, 10);
    LS.setItem(schema.prefix + id, JSON.stringify(schema.newDoc(title)));
    return id;
  }
  async readRaw() {
    const raw = LS.getItem(this.key);
    if (raw === null) throw new Error("This room does not exist on this computer.");
    return raw;
  }
  async writeRaw(raw) {
    LS.setItem(this.key, raw);
  }
}

// ---- GitHub Gist ----------------------------------------------------------------
async function ghError(res) {
  let msg = "";
  try { msg = (await res.json()).message || ""; } catch {}
  if (res.status === 401) return new Error("GitHub rejected the access token. Check it has the gist scope and has not expired.");
  if (res.status === 404) return new Error("Gist not found. Check the room link, or the token cannot see this gist.");
  if (res.status === 403 || res.status === 429) {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const retry = Number(res.headers.get("retry-after"));
    const when = retry
      ? ` Try again in ${retry} seconds.`
      : reset ? ` Try again after ${new Date(reset * 1000).toLocaleTimeString()}.` : " Wait a minute and try again.";
    return new Error("GitHub rate limit reached." + when);
  }
  return new Error(`GitHub error ${res.status}${msg ? ": " + msg : ""}`);
}

const GH = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };

export class GistStore extends Store {
  constructor(id, token, schema = ROOM) {
    super(schema);
    this.id = id;
    this.token = token || "";
    this.etag = null;
    // With a token, unchanged polls (304) are free. Without one, GitHub allows
    // only 60 requests an hour, so poll about once a minute.
    this.pollMs = this.token ? 6000 : 65000;
    this.label = "GitHub Gist";
  }
  headers(extra = {}) {
    const h = { ...GH, ...extra };
    if (this.token) h.Authorization = "Bearer " + this.token;
    return h;
  }
  static async create(token, title, schema = ROOM) {
    const res = await fetch("https://api.github.com/gists", {
      method: "POST",
      headers: { ...GH, Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        description: "SiegeSeal classroom: " + (title || schema.newDoc().title),
        public: false,
        files: { [schema.file]: { content: JSON.stringify(schema.newDoc(title)) } },
      }),
    });
    if (!res.ok) throw await ghError(res);
    return (await res.json()).id;
  }
  async readRaw(conditional) {
    const extra = conditional && this.etag ? { "If-None-Match": this.etag } : {};
    const res = await fetch(`https://api.github.com/gists/${this.id}`, { headers: this.headers(extra), cache: "no-store" });
    if (res.status === 304) return null;
    if (!res.ok) throw await ghError(res);
    this.etag = res.headers.get("etag");
    const f = (await res.json()).files?.[this.schema.file];
    if (!f) throw new Error(`This gist has no ${this.schema.file} file, so it is not ${this.schema.what}.`);
    return f.truncated ? (await fetch(f.raw_url, { cache: "no-store" })).text() : f.content;
  }
  async writeRaw(raw) {
    if (!this.token) throw new Error("You need the room's write key to send. Ask your teacher for the full room link.");
    const res = await fetch(`https://api.github.com/gists/${this.id}`, {
      method: "PATCH",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ files: { [this.schema.file]: { content: raw } } }),
    });
    if (!res.ok) throw await ghError(res);
    this.etag = null; // the next pull refetches once; identical content is then ignored
  }
  update(fn) {
    if (!this.token) return Promise.reject(new Error("You need the room's write key to send. Ask your teacher for the full room link."));
    return super.update(fn);
  }
}

// ---- any URL that answers GET with JSON and accepts PUT ---------------------
export class JsonUrlStore extends Store {
  constructor(url, schema = ROOM) {
    super(schema);
    this.url = url;
    this.etag = null;
    this.pollMs = 4000;
    this.label = "JSON URL";
  }
  async readRaw(conditional) {
    const headers = { Accept: "application/json" };
    if (conditional && this.etag) headers["If-None-Match"] = this.etag;
    const res = await fetch(this.url, { headers, cache: "no-store" });
    if (res.status === 304) return null;
    if (!res.ok) throw new Error(`The storage URL answered ${res.status}.`);
    this.etag = res.headers.get("etag");
    return res.text();
  }
  async writeRaw(raw) {
    const res = await fetch(this.url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: raw });
    if (!res.ok) throw new Error(`The storage URL refused the write (${res.status}).`);
    this.etag = null;
  }
}
