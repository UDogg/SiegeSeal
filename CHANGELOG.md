# Changelog

## Unreleased

### Five-person playground
- One shared chat room for a teacher and up to four assistants, readable by anyone with the link, with no GitHub token. Five places with unique usernames, 100 messages a day, only the sender can edit or delete, and everything is wiped at midnight India time. Every message is signed in its author's browser and checked by every reader.
- **Playground A** keeps the rules on a free Supabase project: setup SQL, an optional nightly job, and an integration test (`tests/playground/supabase.test.mjs`).
- **Playground B** needs no setup: messages are signed Nostr events on public relays, and every reader applies the same rules (`tests/playground/nostr.test.mjs`).
- Guide and comparison: `playground/README.md`.

### Chats last 24 hours
- Siege rooms keep letters, receipts and held couriers for 24 hours (by age, not by count), and each student's browser keeps its copies for the same day.
- New rooms accept letters for 24 hours, so students can reply after being away. A **10 minutes** option keeps the delay-attack lesson.
- Each student's app pins the room's deadline on joining; a later change in the shared store is ignored and reported.
- Replay protection forgets a letter's nonce once the letter is too old to be accepted, so browser storage no longer grows without limit.
- Records expire 24 hours after their last change. Expired entries are not reported as removed.

### Fixes and polish
- Records: "null" no longer appears on the History tab; a key-swap warning on Members now renders as a warning instead of raw text.
- Records: relative times and expiry update live; open "What was signed" panels stay open through syncs; Enter / Ctrl+Enter create a record.
- Both pages: hover and pressed states, arrow-key navigation between tabs, short tab labels on phones.
- The Siege page links back to the start page.
- The records tests run in CI again.

## 1.0.0 (2026-11-19)

First release.

### Protocol and library
- Ed25519-signed envelopes binding sender, recipient, sequence number, timestamp, nonce and a hash link to the sender's previous letter.
- Signed receipts (non-repudiation of receipt), multi-party treaties, and equivocation proofs.
- Canonical length-prefixed encoding with domain-separated signatures.
- Receipts matched to sent letters in constant time; equivocation scan checks signatures only where a fork is possible.
- Installable as a CMake package: `find_package(SiegeSeal)` gives `SiegeSeal::siegeseal`.

### Programs
- `siegeseal`: keygen, fingerprint, sign, verify, verify-envelope.
- `siege_sim`: the Siege of Vharos story.
- `siegeseal_bench`: throughput of each hot path.
- All three take `--version` and `--help`.

### Classroom web app
- **SiegeSeal Records** (the start page): signed create/read/update/delete for 3–5 students, with a Database admin attacker, a signatures on/off switch, removal detection and portable proofs.
- **Siege of Vharos** (`siege.html`): the messaging game; byte-compatible with the C++ library.
- Static site under `share/siegeseal/web`.

### Release build
- Binaries link OpenSSL and the C++ runtime statically, and need only the system C library.
- Hardened: PIE, full RELRO, non-executable stack, stack protector, `_FORTIFY_SOURCE=3`, CET.
