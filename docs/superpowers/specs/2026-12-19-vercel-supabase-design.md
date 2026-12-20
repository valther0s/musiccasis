# WaterMusic on Vercel + Firebase — Design

Date: 2026-12-19
Status: Approved (database changed from Supabase to Firebase at the user's request
after approval)

## Intent

Make WaterMusic deployable and usable as a Vercel app with Firebase (Cloud Firestore)
as the only persistent store, so rooms, queues, guest identities and playback state
survive serverless invocations and are shared by every function instance. Today the app
is a single long-running Python process (`server.py`) whose rooms live in memory, with
SSE push, background threads and local encrypted files. Vercel functions are stateless,
short-lived and can run concurrently, so the backend must be rewritten and real-time
push replaced.

The chosen approach (user picked option 2 out of three) is a full rewrite of the backend
as a Next.js app in TypeScript, using Firebase Admin SDK (`firebase-admin`) against
Firestore on the server only. The frontend stays the existing static HTML/CSS/JS in
`public/`, with the SSE code replaced by polling. (The design was first written for
Supabase/Postgres; the user then asked to use Firebase instead, so storage is Firestore
and everything else is unchanged.)

## Goals

- A Next.js (App Router, TypeScript) app that builds with `next build` and deploys to
  Vercel with static assets from `public/` and `/wm/*` API route handlers.
- All room state in Firestore; no in-memory room state, local files, or background
  threads required for correctness.
- Same URLs, cookies, API shapes, status codes, error codes, Thai error strings, and
  security behavior as `server.py`, except where this document states an adaptation.
- Live-ish updates by polling the existing `GET /wm/room` endpoint (guests ~2s, host
  ~1.5s).
- Automated unit/integration tests for backend logic using an in-memory store adapter.
- README (English + Thai) updated for setup, env vars and deploy.

## Non-goals

- Importing/migrating existing `rooms.json` data or its local encryption keys. Rooms
  are transient party sessions; fresh start.
- Firestore realtime listeners, WebSockets, or any push channel. Polling only.
- Keeping SSE (`/wm/events`) alive for old clients.
- Deleting `server.py`, `requirements.txt`, or existing local Python deployments; they
  stay as the legacy self-hosted version (one small compatibility patch, listed under
  Adaptations).
- Multi-region tuning, custom domains, CI pipelines, or changing the UI/visual design,
  translations, or YouTube player behavior.
- Per-IP rate limiting or auth system changes beyond what is listed.

## Constraints

- Vercel serverless functions: no shared memory, no reliable post-response work, read-only
  filesystem. Node.js runtime for all API routes.
- Firebase is reached only from the server through a service-account key. No Firebase
  SDK, key, or direct client access ever reaches the browser; Firestore security rules
  deny all client reads/writes (Admin SDK bypasses rules).
- Local machine has Node 26 and no working Python; tests and `next build` are the
  verification path here. Live Firebase/browser e2e requires the user's project
  credentials and happens at deploy time.
- Assumed scale/plan: a party room with tens of guests (up to ~50), on Vercel Hobby
  (Fluid compute: 300s default and max function duration) and Firebase Spark (free)
  plan. If much larger rooms or paid tiers are expected, the presence-write throttling
  and CAS retry budget below should be revisited.
- Firestore calls go over the network per request (no connection reuse guaranteed in
  serverless); each request is a small number of document reads/writes/transactions.
  One room document stays far below Firestore's 1 MiB document limit (max 300 queue
  items plus session maps is well under 200 KB).

## Approaches considered

1. Port `server.py` logic to Vercel Python functions + a hosted database, polling instead
   of SSE. Smallest diff, but keeps a Python serverless runtime and can't be run locally
   here; less idiomatic on Vercel.
2. **Chosen:** rewrite backend as Next.js + TypeScript on Vercel, Firebase Admin SDK +
   Firestore (`firebase-admin`), static `public/` frontend, polling instead of SSE. Most
   work and behavior-drift risk, but standard Vercel stack, testable locally with Node.
3. Keep `server.py` as a long-running server with cloud storage only. Keeps SSE and
   threads intact but needs a persistent host, not Vercel; rejected because it does not
   meet the request.

## Architecture

```
Browser (public/*.html + *.js, unchanged UI)
  |  fetch /wm/* (cookies) + 2s / 1.5s polling of GET /wm/room
  v
Next.js App Router on Vercel
  app/wm/[...path]/route.ts   -> GET/POST dispatch (single catch-all)
  lib/                        -> rooms, auth, http helpers, youtube, invite crypto, qr
  |  firebase-admin (service account, server-only)
  v
Cloud Firestore: wm_rooms, wm_rate_limits
```

`server.py` is the behavioral reference for every endpoint; it should be read alongside
this document when planning. Logic may be reorganized into `lib/` modules, but behavior
must match unless an adaptation is listed below.

### Next.js layout (target)

```
package.json, tsconfig.json, next.config.ts, vitest.config.ts, .env.example
app/wm/[...path]/route.ts        # catch-all GET + POST, runtime = "nodejs"
lib/store.ts                     # RoomStore interface + in-memory implementation
lib/firebase-store.ts            # Firestore implementation (firebase-admin)
lib/deps.ts                      # builds Firebase app + default deps from config
lib/rooms.ts                     # room helpers + operations (claim, join, add, pos, ...)
lib/auth.ts                      # hashing, cookies, AES-GCM invite tokens, rate limits
lib/http.ts                      # response/cookie/JSON/body/validation helpers
lib/util.ts                      # cleanStr, numDur
lib/youtube.ts                   # search, watch details, oEmbed, age ratings
lib/qr.ts                        # qrcode -> SVG
firestore.rules                  # deny all direct client access (Admin SDK only)
tests/*.test.ts                  # vitest
public/                          # existing frontend files (+ polling edits in JS)
```

Static routes: Next serves `public/` at `/`. Rewrites in `next.config.ts`:
`/` → `/index.html`, `/r/:room` → `/guest.html`, `/host/:room` → `/host.html`
(room name stays in the browser URL; the JS already parses it from `location.pathname`).
`/guide/*`, `/style.css`, `*.js`, `favicon.svg` are served directly from `public/`.
CSP headers from `server.py` (`GUEST_CSP` for guest/index, `HOST_CSP` for host) are
applied to the HTML responses via `next.config.ts` headers for `/`, `/index.html`,
`/guest.html`, `/r/:path*`, `/host/:path*`, `/host.html` (verify headers also apply to
rewritten paths; use middleware if not). No Next runtime scripts should be injected into
the static pages.

## Data model and concurrency

Firestore (Native mode), two top-level collections, all numeric times in epoch seconds
(no Firestore `Timestamp` conversions):

- `wm_rooms/{roomDocId}` → `{ key: string, data: <room object>, version: number,
  host_seen: number, closed_at: number | null }`.
  `roomDocId = sha256_hex(roomKey)` because Firestore document IDs cannot contain `/`,
  cannot be `.`/`..`, and cannot match `__.*__`, while WaterMusic room names may contain
  `__`. The real room key stays in `key` and `data.key`. `host_seen` and `closed_at`
  mirror `data.host_seen`/`data.closed_at` as top-level numbers for sweeps.
- `wm_rate_limits/{sha256_hex(tag)}` → `{ tag: string, hits: number[], updated_at: number }`.
  `hits` holds failure timestamps (epoch seconds); `updated_at` is the last hit time for
  pruning. A hash of the tag is the doc ID (tags contain `|` and invite ciphertexts;
  hashing keeps IDs short and safe and hides invite ciphertext in doc IDs).

`firestore.rules`:

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if false; }
  }
}
```

`data` is the room snapshot, same field names/semantics as the Python room dict minus
`cond` (timestamps as epoch seconds, like Python): `key, password {salt, hash},
host_token_hash, host_session, host_expires_at, host_seen, queue, now, playing, pos, at,
dur, admins, guest_invite, guest_sessions, seen, seq, cmd_seq, cmd, play_guard_until,
playback_revision, last_skip, accepting, song_limit, fullscreen, created_at, closed,
closed_at`. `seen` (guest id → last-seen epoch) is now persisted, not memory-only.

**Atomic updates — optimistic CAS in the app layer backed by Firestore transactions.**
`RoomStore.updateRoom(key, expectedVersion, data)` runs a Firestore transaction:
read the room doc; if missing or `version !== expectedVersion` return `false` (no
write); otherwise write the full doc with `version = expectedVersion + 1` and return
`true`. `insertRoom(key, data)` runs a transaction that writes only if the doc does not
exist (returns `false` if it does). The operation logic runs outside the Firestore
transaction:

1. Read document `(data, version)` (or treat as missing).
2. Apply the operation in TypeScript to a cloned room object (password hashing, YouTube
   fetch, invite creation etc. happen before or outside the CAS step as appropriate).
3. If the room state changed, call `updateRoom(key, version, newData)`; `false` means
   another writer won.
4. On conflict, re-read and retry the whole operation (up to 12 attempts with a few ms
   of jittered backoff; then 503 with a Thai retry error). Creating a room uses
   `insertRoom`; `false` means re-read and re-evaluate (e.g. `claim` finds the room now
   exists). Operation logic never runs inside a Firestore transaction, so side effects
   like `addRateHit` cannot repeat on a Firestore retry.
5. Generator/response side effects (cookies, JSON) are produced only after the commit.

Read-only requests (`GET /wm/search`, `GET /wm/admin/check`) do not write.
`GET /wm/host/check` still refreshes `host_seen` (CAS write) as in Python, and
`GET /wm/room` refreshes presence only when it is stale enough to matter, so
most polls are pure reads and do not rewrite the room row:

- guest-authenticated: write `seen[guest.id] = now` only if the stored value is missing
  or older than 10s (well inside the 45s `host_active` / 75s online windows);
- valid `hostSession`: write `host_seen = now` only if stored `host_seen` is older than
  10s (3s `/wm/host/pos` reports already refresh it while playing).

These presence refreshes are CAS writes that do not change `seq` or playback fields.
At tens of guests this keeps room-row writes to a few per second at most, so CAS
conflicts with `add`/`skip`/`pos` stay occasional and retries succeed. Every other
mutation still uses the same CAS loop.

`seq` increments exactly where Python called `bump(room)` (state changes clients must
see); playback position samples write the row without bumping `seq`. `admins` stores
`sha256(token) -> issued_at` (epoch seconds), `guest_sessions` stores
`sha256(token) -> {id, nickname, expires_at}`; same token/cookie scheme as Python.

**Cleanup without a background worker.** Best-effort opportunistic sweep, throttled to
~once per 60s per instance and triggered from request handling: close rooms whose
`host_seen` is older than `HOST_TIMEOUT` (300s) by CAS-applying
`close_room(room, "timeout")`; delete rooms closed more than
`ROOM_TTL_AFTER_CLOSE` (300s) ago; delete rate-limit docs not touched for 40s. Queries
use only single-field range filters (Firestore's automatic single-field indexes, no
composite indexes): `wm_rooms.where("host_seen", "<", cutoff).limit(100)` then keep docs
with `closed_at === null`; `wm_rooms.where("closed_at", "<", cutoff).limit(100)`;
`wm_rate_limits.where("updated_at", "<", cutoff).limit(100)`. Expired sessions are
treated as invalid at use (as in Python); stale `seen` entries do not count toward
`guests_online` (75s window). Cleanup failures are logged, never fail the request.
There is no guarantee a room closes at exactly 5 minutes, only that it is closed when
any request next sweeps after the timeout.

**Rate limiting.** Same tags (`pw|<room>`, `join|<sha256(invite or room)>`) and rule
(>= 5 failed attempts within 40s → 429) backed by `wm_rate_limits/{sha256(tag)}`:
`countRateHits(tag, since)` reads the doc and counts `hits > since` (missing doc → 0);
`addRateHit(tag, at)` runs a transaction reading the doc, dropping hits `<= at - 40`,
appending `at`, setting `tag`/`updated_at = at` (creating if missing);
`deleteRateHitsBefore(cutoff)` deletes docs with `updated_at < cutoff`. Password hashing uses
Node `crypto.scryptSync` with the same parameters/salt/hash hex format as Python
(`_hash_password` / `_verify_password`), so verification logic is equivalent.

**Metadata.** No background metadata worker/queue: `/wm/search` already returns full
metadata (and fills an in-process cache); `/wm/add` uses cached metadata when present,
otherwise fetches it synchronously via the YouTube helpers (bounded by their fetch
timeouts, with the existing placeholder/fallback behavior). In-memory caches (YouTube
metadata, age ratings) are per-instance best-effort; resetting them is harmless.

## API and behavior (ports of `server.py`)

Single `app/wm/[...path]/route.ts` dispatching GET/POST like `Handler.do_GET` /
`do_POST`. All endpoints and semantics are ported as-is, including:

- `GET /wm/health` → `{ok:true}` (room count optional/omitted).
- `GET /wm/qr.svg?data=…` (QR via npm `qrcode` as SVG), `GET /wm/search`,
  `GET /wm/room`, `GET /wm/admin/check`, `GET /wm/host/check`.
- `POST /wm/guest/join|nickname|leave`, `/wm/add`, `/wm/remove`, `/wm/skip`,
  `/wm/host/claim|invite|move|clear|pos|accepting|song-limit|cmd`,
  `/wm/admin/login|logout|close`.
- Error mapping and bodies: `RoomNotFound` 404 `{error, code:"room_missing"}`,
  `RoomClosed` 410 `{error, reason}`, `GuestJoinRequired` 401 `{error,
  code:"join_required"}`, `StaffRequired` 403 `{error, code:"staff_required"}`,
  `ValueError` 400 `{error}`, unexpected 500 `{error:"เกิดข้อผิดพลาด"}` (log stack).
  `public_state` output and `decorated` fields unchanged (never expose password,
  tokens, sessions, invite, or hashes).
- Cookie names/attributes unchanged: `prefix + "_" + sha256(roomKey)[:12]` with
  `__Host-wmh`, `__Host-wma`, `__Host-wmg`; `Path=/; Max-Age=…; HttpOnly; Secure;
  SameSite=Strict`; legacy `wmg` cookie migration path preserved. `hostSession`
  generation pinning and `_is_host` checks unchanged.
- Password/validation rules, token formats, `valid_name`, `guest_nickname`,
  `MAX_QUEUE=300`, `MAX_JSON_BYTES=16 KiB`, playback revision/guard/seek logic
  (`_update_playback`), song-limit logic, close/claim/reopen semantics: identical.

**Adaptations required by the platform (explicit):**

1. **No SSE.** `/wm/events` is removed. Presence (`host_seen`, `seen`) is refreshed by
   polling `GET /wm/room`: a guest-authenticated call touches `seen[guest.id]`; a valid
   `hostSession` call touches `host_seen` (throttled as described under concurrency,
   without changing `seq` or playback fields); admin calls do not write. `host_seen`
   expiry therefore follows polling/`pos` reports rather than an open stream.
   **Legacy compatibility:** because the shared `public/*.js` frontend now polls,
   `server.py`'s `_room_state` gets the same small patch — when a valid host polls
   `GET /wm/room` (with `hostSession`), set `room["host_seen"] = time.time()` — so an
   idle legacy room is not closed after 5 minutes. Guest polling already touches `seen`
   in `server.py`. No other `server.py` changes.
2. **Invite token crypto.** `guest_invite` is no longer Python Fernet with a local key
   file. It is AES-256-GCM with random 12-byte IV using a key derived as
   `sha256(WATERMUSIC_SECRET)`, encoded base64url; decrypt returns the 6-digit PIN or
   empty on tamper/wrong key. Same one-time generation, display, and invite-URL role as
   before. `WATERMUSIC_SECRET` is a required server env var.
3. **Origin/public URL.** `WATERMUSIC_PUBLIC_URL` becomes an optional override; when
   unset, origin/URLs (claim `joinUrl`, host invite base/QR, `/wm/qr.svg` default) are
   derived from the incoming request (`x-forwarded-proto`/host or `request.url`).
   `WATERMUSIC_BASE` path prefix is dropped (app is deployed at the domain root).
4. **POST request validation.** Keep same-origin checks (`Sec-Fetch-Site` in
   `null|same-origin|none`, `Origin` absent or equal to the expected origin), strict
   `Content-Type: application/json`, JSON object body, 16 KiB max enforced while reading
   the body (413). Do not require `Content-Length` or reject `Transfer-Encoding`, since
   HTTP/2/proxy requests may legitimately lack/alter them.
5. **No background workers.** Metadata fetched inline (see above); cleanup via
   opportunistic sweep (see above); YouTube age checks use in-process async probes with
   the same timeout budgets (`search` ~1.2s wait, `add` 2s wait) and module-level caches.
   The catch-all route sets `export const maxDuration = 60`: worst-case synchronous
   `/wm/add` (age check ~2s + oEmbed 10s + watch page 12s) and `/wm/search` (~13s) fit
   comfortably, and 60s is allowed on Hobby (maximum 300s with Fluid compute). `/wm/add`
   stays synchronous rather than returning a placeholder early; the placeholder/fallback
   metadata behavior still applies when YouTube fetches fail or time out.
6. **YouTube helpers.** Port `extract_video_id`, `yt_search` (parse
   `var ytInitialData = {...};` and walk `videoRenderer`), `_watch_details` (parse
   `var ytInitialPlayerResponse = ...` with a balanced-JSON scanner; age gate detection),
   `link_item` (oEmbed then watch fallback), `video_age_ratings` (YouTube Data API batch
   when `WATERMUSIC_YOUTUBE_API_KEY` is set; otherwise watch-page probes with
   concurrency limit and TTL cache), `youtube_thumbnail`. Use timeouts/AbortController on
   every outbound fetch; failures degrade the same way as Python (placeholder metadata,
   not-found results, age rating unknown ≠ restricted).

## Frontend changes (only real-time plumbing)

- `public/guest.js`: replace `EventSource` (`connect`/`stopRoomStream`/`onerror`) with a
  polling loop (~2000ms) calling `GET /wm/room?room=…` (`cache: "no-store"`), non-
  overlapping (skip if a request is in flight), immediate first poll. Handle 404/410 via
  existing `showRoomEnd`, 401 → `showAccess`, 200 → update `S`, `nickname`,
  `admin` via `setAdmin`, `render()`; `S.closed` → `showClosed`. Stop on
  closed/leave. Network errors are silent and retried next tick. Remove invite/hash
  handling changes: none (unchanged).
- `public/host.js`: replace `EventSource` `connect()`/`onerror`/reconnect with polling
  `GET /wm/room?room=…&hostSession=…` every ~1500ms, immediate first poll. 401 →
  existing `handleHostSessionStatus`; 404/410 → `showClosed`; 200 → apply the same
  state handler currently in `state` listener: `S = state`, set
  `hostSessionEstablished = true`, clear satisfied `playbackIntent`, `render()`,
  `handleCmd()`, `syncPlayer()`. Keep `start()`/`stopRoomStream`-like teardown and
  `checkHostSession` usage coherent. Playback reporting (`/wm/host/pos` every 3s and
  on events) is unchanged.
- `public/index.html`, `landing.js`, `i18n.js`, `style.css`, `song-limit.js`, guide
  images: unchanged.

## Configuration and deployment

- Env vars (server-only): `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`,
  `FIREBASE_PRIVATE_KEY` (service-account fields; literal `\n` in the key is converted
  to newlines), `WATERMUSIC_SECRET` (required); `WATERMUSIC_YOUTUBE_API_KEY`,
  `WATERMUSIC_PUBLIC_URL` (optional). Documented in `.env.example` and README.
- Setup: create a Firebase project with Cloud Firestore (Native mode) enabled; create
  a service account key (Project settings → Service accounts → Generate new private key)
  and copy `project_id`, `client_email`, `private_key` into the three env vars; publish
  `firestore.rules` (Firebase console Rules tab, or `firebase deploy --only
  firestore:rules`). Then `npm install`; `npm run dev` with `.env.local`; `npm test`;
  `npm run build`; deploy via Vercel (import repo or `vercel`) with the same env vars.
  No `vercel.json` should be needed unless Next config can't express a rewrite/header;
  no database schema or index creation step is needed (Firestore creates collections
  on first write and has automatic single-field indexes).
- Legacy `server.py`, `requirements.txt`, `rooms.json`, `.gitignore` additions for
  Next (`node_modules`, `.next`, `.env*` except `.env.example`) coexist.

## Testing and verification

- Vitest with an in-memory `RoomStore` implementation and injected clock; tests call the
  same dispatch functions as the route handler with `Request` objects and a fake
  YouTube layer.
- Cover: claim/create/409 takeover/force/wrong password/rate-limit 429; admin
  login/check/logout/close; guest join by PIN and invite, bad invite/PIN, rename, leave,
  legacy cookie; add (url/videoId/age-restricted/accepting/song limit/queue cap/auto-
  start when host active), remove/skip/move/clear/song-limit/cmd/accepting; host pos
  (position, revision control rules, seek jump, fullscreen, ended advance, error skip);
  close/timeout/TTL sweep; public_state redaction and cookie attributes; HTTP checks
  (origin, content type, body limit, invalid JSON, NaN); invite encryption round-trip
  and tamper; YouTube parsers with fixture snippets and video-ID extraction.
- `npm run build` must pass. No live browser/Firebase e2e is possible here (no project
  credentials); README lists manual smoke steps to run after deploy.

## Calls made (builder can treat these as settled)

- Fresh database; no `rooms.json` import or key reuse (user did not ask to carry data
  over; rooms are transient).
- Polling intervals: guest 2000ms, host 1500ms; full state each poll; no conditional
  204 optimization.
- Room state as one document per room in `wm_rooms` with a separate `version` field and
  CAS retries rather than normalized subcollections.
- Firestore doc IDs are hashed (`sha256(roomKey)` / `sha256(tag)`) so names like `__x__`
  work and IDs are always valid; rate limits are one doc per tag with a hits array
  (no composite indexes, no cleanup scan of hits rows).
- AES-256-GCM invite tokens keyed by `WATERMUSIC_SECRET` instead of Fernet key files.
- Inline metadata fetch on add; opportunistic sweep instead of cron.
- Polling instead of Firestore realtime listeners.
- Keep `server.py` as legacy, with only the host-presence patch in `_room_state` so the
  polling frontend keeps legacy rooms alive while idle.
- Assume party scale (tens of guests), Vercel Hobby + Firebase Spark; throttle presence
  writes (10s freshness) and retry CAS up to 12 times.
- Inline YouTube metadata on `/wm/add` with route `maxDuration = 60` (Hobby default max
  is 300s with Fluid compute).

## Open items for the builder

- Pick current stable Next.js/React/firebase-admin/qrcode/vitest versions and compatible
  TypeScript config; confirm rewrite + CSP header behavior for static HTML in `public/`
  on that version and use middleware if headers don't stick on rewrites.
- Exact module boundaries and helper APIs inside `lib/`; how the dispatch layer wires
  store/youtube/clock for tests.
- `next.config.ts` vs `vercel.json` for rewrites/headers.
- Error/edge-case coverage gaps discovered while porting each Python branch.
