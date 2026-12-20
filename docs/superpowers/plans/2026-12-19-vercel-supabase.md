# WaterMusic Vercel + Supabase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the single-process Python backend with a Next.js (App Router, TypeScript) app on Vercel that stores all room state in Supabase Postgres and updates the existing static frontend by polling.

**Architecture:** One catch-all route handler (`app/wm/[...path]/route.ts`) dispatches to an API layer (`lib/api.ts`) that calls room operations (`lib/rooms.ts`). Operations read/mutate a room JSONB row through a `RoomStore` (Supabase in production, in-memory in tests) using optimistic compare-and-swap on a `version` column. The existing `public/*.html|js|css` files are served by Next.js via rewrites; only the SSE code in `guest.js`/`host.js` is replaced with polling.

**Tech Stack:** Next.js (current stable, App Router) + TypeScript, React (required peer of Next, no React UI), `@supabase/supabase-js` (service role, server-only), `qrcode` (SVG), Vitest for tests, Supabase Postgres.

**Spec:** `docs/superpowers/specs/2026-12-19-vercel-supabase-design.md`

**Behavioral reference:** `server.py` is the source of truth for every endpoint's logic, validation order, error strings, status codes and state transitions. Where this plan names an endpoint, port the matching `Handler` method/branch from `server.py` unless the spec's Adaptations say otherwise.

## Global Constraints

- Environment variables (server-only): required `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `WATERMUSIC_SECRET`; optional `WATERMUSIC_YOUTUBE_API_KEY` (default `""`), `WATERMUSIC_PUBLIC_URL` (default `""`). Never expose any Supabase key or `WATERMUSIC_SECRET` to the browser or `NEXT_PUBLIC_*` vars.
- Route handler: `export const runtime = "nodejs"`, `export const maxDuration = 60`. No SSE route (`/wm/events` returns 404 via the catch-all), no background threads/workers, no filesystem state.
- Constants (exact): `MAX_QUEUE = 300`, `MAX_JSON_BYTES = 16 * 1024`, `GUEST_STALE = 75`, `HOST_TIMEOUT = 300`, `ROOM_TTL_AFTER_CLOSE = 300`, `COOKIE_MAX_AGE = 14 * 86400`, `RATE_WINDOW = 40`, rate limit `>= 5` failures per tag per window, `MAX_CAS_RETRIES = 12`, sweep min interval `60` seconds, presence write freshness `10` seconds, host poll `1500` ms, guest poll `2000` ms.
- Cookies: names `__Host-wmh_<sha256(roomKey).hex[:12]>`, `__Host-wma_…`, `__Host-wmg_…`, legacy `wmg_…`; attributes `Path=/; Max-Age=<n>; HttpOnly; Secure; SameSite=Strict`.
- Security/behavior: passwords only as salted scrypt hashes (`N=16384, r=8, p=1`, keylen 64, hex salt/hash) and never in responses; tokens stored/evaluated as SHA-256 hashes; `public_state` must never expose password, hashes, sessions, invite or `seen`; error codes/strings and Thai messages copied verbatim from `server.py`.
- Data: fresh Supabase database (no `rooms.json` import); `wm_rooms` and `wm_rate_hits` have RLS enabled with no policies.
- Frontend: only `public/guest.js` and `public/host.js` polling code change (plus the one `server.py` `_room_state` host-presence patch). Other `public/*` files stay byte-identical.
- Tests must not call the network, the real Supabase, or depend on real time. Commit after each task with `git -c user.name="Tonwalter888" -c user.email="tonwater2545@gmail.com" commit -m "…"` (repo has no git identity configured).

## Review Focus

- Concurrent mutations on the same room (two adds, add + host position report, join + claim) must not lose updates; CAS conflicts must retry the whole operation from fresh state and never return a cookie/response for an uncommitted write. Owned by Tasks 5, 8, 9 (conflict-injection tests).
- A failed/timed-out YouTube call must never 500 `/wm/add` or `/wm/search`; add still queues the item with body/client metadata fallback, search returns `[]`-safe failure only as 500 if YouTube truly errors (Python behavior) — metadata fallback and age probe abort are tested in Tasks 6, 8.
- Malformed or hostile inputs: invalid/duplicate/missing `Content-Type`, bodies over 16 KiB or split across chunks, invalid UTF-8/JSON arrays/primitives, forged or legacy cookies, tampered base64url invites, room names with `/ ? # % & = + : ; " < > | \` backtick, control characters, lone surrogates or only dots. Owned by Tasks 2, 3, 7.
- Stale/expired state: expired guest/admin sessions with still-valid cookies, malformed/`null` timestamps, playback position/revision reports arriving after the song advanced or from an older revision, host timeout while idle, closed-room TTL deletion. Owned by Tasks 5, 7, 8.
- Payload/API compatibility with the existing browser code: exact field names in `public_state`/`decorated`, `Set-Cookie` present on the right responses (claim, admin login, join, leave/logout clears 3 cookies, legacy guest migration sets new + clears legacy), and `GET /wm/room` working for guest, admin, and host-cookie-with-`hostSession` callers without requiring the guest cookie. Owned by Tasks 7, 9.

---

### Task 1: Scaffold Next.js project, static routing, CSP, schema, tooling

**Files:**
- Create: `package.json`, `tsconfig.json`, `next.config.ts`, `vitest.config.ts`, `next-env.d.ts` (generated), `supabase/schema.sql`, `.gitignore` (append if exists)
- Verify existing: `public/*`, `server.py`, `requirements.txt`

**Interfaces:**
- Produces: `npm test` (vitest run), `npm run build`, `npm run dev`, `npm start`; rewrites `/` → `/index.html`, `/r/:room` → `/guest.html`, `/host/:room` → `/host.html`; CSP headers on HTML routes (`GUEST_CSP` for `/`, `/index.html`, `/guest.html`, `/r/:path*`; `HOST_CSP` for `/host.html`, `/host/:path*`), identical strings to `server.py`'s `PAGE_CSP`/`GUEST_CSP`/`HOST_CSP`.

- [ ] Install deps: `npm init -y` then `npm install next@latest react@latest react-dom@latest @supabase/supabase-js qrcode` and `npm install -D typescript @types/node @types/react @types/react-dom @types/qrcode vitest`. Scripts: `dev: next dev`, `build: next build`, `start: next start`, `test: vitest run`. `tsconfig.json` strict, `moduleResolution: "bundler"`, `paths: { "@/*": ["./*"] }`, include `next-env.d.ts`, `.next/types/**/*.ts`, `**/*.ts`. `vitest.config.ts`: `test: { environment: "node", include: ["tests/**/*.test.ts"] }` with `resolve.alias` `@` → repo root.
- [ ] Create `supabase/schema.sql` exactly as in the spec (tables `wm_rooms`, `wm_rate_hits`, index, `enable row level security`, no policies).
- [ ] `next.config.ts`: `async rewrites()` returning the three rewrites above; `async headers()` adding `Content-Security-Policy` (the two CSP strings) and `Cache-Control: no-store` to the HTML sources listed above (keep `public/` defaults for assets otherwise). Confirm on the built server that headers appear on `/r/x` and `/host/x` responses; if Next does not apply headers to rewritten sources, add `middleware.ts` matching those paths and setting the header there instead.
- [ ] Append to `.gitignore`: `node_modules/`, `.next/`, `out/`, `coverage/`, `.env*.local`, `.env`.
- [ ] Verify: `npm run build` passes; then `npm start` in background and `curl -sI http://localhost:3000/r/test` returns 200 with guest CSP, `/host/test` returns 200 with host CSP, `/` contains `WaterMusic`, `/guide/step-copy.jpg` returns 200. Stop the server.
- [ ] Commit (`chore: scaffold Next.js app for Vercel + Supabase`).

### Task 2: Core types, errors, config, HTTP helpers

**Files:**
- Create: `lib/types.ts`, `lib/errors.ts`, `lib/config.ts`, `lib/http.ts`, `lib/util.ts`
- Test: `tests/http.test.ts`, `tests/config.test.ts`, `tests/util.test.ts`

**Interfaces:**
- Produces (in `lib/types.ts`): `PasswordHash {salt, hash}`, `GuestSession {id, nickname, expires_at, legacy_cookie?}`, `QueueItem {id, videoId, title, author, thumb, art, duration: number|null, by, nickname, at}`, `Room` (exact keys from spec's data model, including `closed: string|null`, `closed_at: number|null`), `PublicItem`, `PublicState`, `VideoInfo {videoId,title,author,duration,thumb,art}`, `YoutubeResult extends VideoInfo {album?}`, `ApiResult {status, body, cookies?}`, and `Youtube` interface: `search(term): Promise<YoutubeResult[]>`, `extractVideoId(url: string): string|null`, `isValidVideoId(id: unknown): id is string`, `videoAgeRatings(ids: string[], o: {watchWait: number; reservedSlots?: number}): Promise<Record<string, boolean|null>>`, `cachedMeta(id): YoutubeResult|null`, `storeMeta(id, info): void`, `linkItem(id): Promise<VideoInfo>`. Also `VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/` and `NAME_BAD_RE = /[/\\?#%&=+:;@$^*"<>|{}\[\]`]/`.
- Produces (`lib/errors.ts`): `ApiError(status, body)`, `BadRequestError(message)`, `RoomClosedError(reason)`, `RoomNotFoundError`, `GuestJoinRequiredError`, `StaffRequiredError`, `BusyError`.
- Produces (`lib/config.ts`): `Config {supabaseUrl, supabaseServiceRoleKey, secret, youtubeApiKey, publicUrl}`, `ConfigError`, `loadConfig(env = process.env): Config`.
- Produces (`lib/http.ts`): `jsonResponse(status: number, body: unknown, cookies?: string[]): Response` (content-type `application/json; charset=utf-8`, `Cache-Control: no-store`, one `Set-Cookie` per cookie), `readJsonBody(request: Request): Promise<Record<string, unknown>>`, `isSameOrigin(request: Request, expectedOrigin: string): boolean`.
- Produces (`lib/util.ts`): `cleanStr(value: unknown, limit: number): string` (port of Python `_clean_str`: `String(value || "")`, keep chars `>= " "` (so control chars removed, space kept), trim, slice `limit`), `numDur(value: unknown): number | null` (port of `_num_dur`: truncate numeric value; only `0 < n <= 86400`).

- [ ] Tests first (`tests/config.test.ts`): missing each required env throws `ConfigError` naming the variable; defaults (`youtubeApiKey`/`publicUrl` `""`); trailing slash stripped from `publicUrl`.
- [ ] Tests first (`tests/http.test.ts`): `jsonResponse(401, {error:"x"})` has status/body/content-type/no-store; two cookies become two `set-cookie` entries; `readJsonBody` returns `{}` for empty body, parses objects, rejects `text/plain` with `ApiError` 415 `{error:"กรุณาส่งข้อมูลแบบ JSON"}`, rejects valid JSON array `[1]` and scalar `"x"` with 400 `{error:"ข้อมูลคำขอไม่ถูกต้อง"}`, rejects `{"a":NaN}`/truncated JSON with 400, rejects invalid UTF-8 bytes with 400, rejects a 16 KiB+1 body (including a multi-chunk stream) with 413 `{error:"ข้อมูลคำขอใหญ่เกินไป"}`, accepts exactly 16384 bytes; `isSameOrigin` true for absent Origin + absent `Sec-Fetch-Site`, true for matching origin, false for other origin, cross-site `Sec-Fetch-Site`, or duplicate Origin (`"https://a, https://a"`).
- [ ] Tests (`tests/util.test.ts`): `numDur` accepts `"123"`/`123.9` → 123, rejects `0`, negatives, `86401`, `"abc"`, `null`, `Infinity`; `cleanStr("a\u0001b\n  c  ", 10)` → `"ab c"`-style (control chars removed, trimmed, sliced), non-string values coerced like `String(value || "")` (`0` → `""`, `false` → `""`, `123` → `"123"`).
- [ ] Run `npx vitest run tests/config.test.ts tests/http.test.ts tests/util.test.ts` → fail (modules missing). Implement the files; `readJsonBody` reads `request.body` via reader, counts bytes, decodes with `new TextDecoder("utf-8", { fatal: true })`, accepts only `content-type` whose media type is `application/json` (params allowed, comma/duplicates rejected). `isSameOrigin`: `Sec-Fetch-Site` must be absent or in `same-origin`/`none`; Origin header must be absent or exactly `expectedOrigin`.
- [ ] Run tests → pass. Commit (`feat: add types, errors, config, util and HTTP helpers`).

### Task 3: Auth primitives and invite token crypto

**Files:**
- Create: `lib/auth.ts`
- Test: `tests/auth.test.ts`

**Interfaces:**
- Produces: constants `HOST_COOKIE="__Host-wmh"`, `ADMIN_COOKIE="__Host-wma"`, `GUEST_COOKIE="__Host-wmg"`, `LEGACY_GUEST_COOKIE="wmg"`, `COOKIE_MAX_AGE=14*86400`, `RATE_WINDOW=40`, `MAX_RATE_HITS=5`, `TOKEN_RE=/^[A-Za-z0-9_-]{22,64}$/`; `hashToken(token: string): string` (sha256 hex of `"wm.tok." + token`), `hashPassword(password: string, salt?: Buffer): PasswordHash`, `verifyPassword(password: string, saved: unknown): boolean`, `timingSafeEqualStr(a: string, b: string): boolean`, `cookieName(roomKey: string, prefix: string): string`, `parseCookie(header: string | null, name: string): string`, `authCookie(name: string, raw: string, maxAge = COOKIE_MAX_AGE): string`, `encryptInvite(pin: string, secret: string): string`, `decryptInvite(invite: string, secret: string): string`.
- `hashPassword` uses Node `scryptSync(password, salt ?? randomBytes(16), 64, { N: 16384, r: 8, p: 1, maxmem: 2**25 })`, salt 16 random bytes, both hex. `verifyPassword` accepts only `{salt, hash}` objects and returns false on any parse error. `encryptInvite`/`decryptInvite`: AES-256-GCM, key `sha256(secret)`, 12-byte random IV, layout `base64url(iv || tag || ciphertext)`; decrypt returns `""` for non-string/empty/invalid/tampered/wrong-secret and only returns an ASCII string.

- [ ] Tests: password hash round-trip + wrong password + malformed saved values (`null`, `[]`, bad hex, missing fields) → false; hash format is 32-char salt + 128-char hash hex; `hashToken("abc")` equals known hex of `sha256("wm.tok.abc")`; `cookieName("Party", HOST_COOKIE)` equals `"__Host-wmh_" + sha256("Party").hex.slice(0,12)` (no `=` padding in name); `parseCookie` finds named cookie among several, rejects value failing `TOKEN_RE` (short/long/bad chars), ignores malformed parts; `authCookie` string equals `name=raw; Path=/; Max-Age=1209600; HttpOnly; Secure; SameSite=Strict`; `authCookie(n, "", 0)` has `Max-Age=0`; invite round-trip returns the 6-digit PIN; same PIN encrypts to two different strings; decrypt fails with wrong secret, flipped character, truncated, empty, non-base64url.
- [ ] Verify fail → implement → verify pass. Commit (`feat: add auth primitives and invite encryption`).

### Task 4: Room store — interface, memory store, Supabase store

**Files:**
- Create: `lib/store.ts`, `lib/supabase-store.ts`
- Test: `tests/store.test.ts`, `tests/supabase-store.test.ts`

**Interfaces:**
- Produces (`lib/store.ts`):
  - `RoomRow {data: Room; version: number}`, `RoomStore` with `getRoom(key): Promise<RoomRow|null>`, `insertRoom(key, data): Promise<boolean>` (false if key exists), `updateRoom(key, expectedVersion, data): Promise<boolean>` (CAS on `version`, writes `version = expectedVersion + 1`, returns false when 0 rows matched), `deleteRoom(key): Promise<void>`, `listExpiredHostKeys(cutoff: number): Promise<string[]>` (not closed, `host_seen < cutoff`), `listOldClosedKeys(cutoff: number): Promise<string[]>` (`closed_at < cutoff`), `countRateHits(tag, since: number): Promise<number>` (`ts > since`), `addRateHit(tag, at: number): Promise<void>` (`ts = at`), `deleteRateHitsBefore(cutoff: number): Promise<void>`. All numeric times are epoch seconds.
  - `createMemoryStore(initial?: Room[]): RoomStore` — deep-clones with `structuredClone` on every read/write so callers can mutate returned data.
- Produces (`lib/supabase-store.ts`): `createSupabaseStore(client: Pick<SupabaseClient, "from">): RoomStore`. Column mapping: `wm_rooms(key, data, version, host_seen, closed_at)` — only use columns in `supabase/schema.sql`; `host_seen`/`closed_at` written as ISO timestamps derived from `data.host_seen`/`data.closed_at`, filters compare with ISO cutoff. `insertRoom` returns false on Postgres unique violation code `23505`, throws otherwise. Rate hits table `wm_rate_hits(tag, ts)` with ISO `ts`.

- [ ] `tests/store.test.ts`: memory store insert true then false; get returns clone (mutating result doesn't change stored); update wrong version false, right version true and bumps version/data; delete; `listExpiredHostKeys` excludes closed and newer rooms; `listOldClosedKeys`; rate hit count window and prune.
- [ ] `tests/supabase-store.test.ts`: pass a small stub client whose `.from(table)` returns a chainable recorder; assert `updateRoom("k", 3, room)` calls `update` with `version: 4`, `host_seen` ISO string, chains `.eq("key","k").eq("version",3).select("key")` and returns false for empty result/true for one row; `insertRoom` maps `error.code === "23505"` → false and other errors → throw; `countRateHits` uses `count: "exact", head: true` with `.eq("tag", tag).gt("ts", iso)`; `listExpiredHostKeys` filters `.is("closed_at", null)` and `.lt("host_seen", iso)`.
- [ ] Verify fail → implement → pass. Commit (`feat: add room store with memory and Supabase implementations`).

### Task 5: Domain helpers, CAS transaction, sweeper

**Files:**
- Create: `lib/rooms.ts` (helpers portion), `lib/cleanup.ts`
- Test: `tests/room-helpers.test.ts`, `tests/cleanup.test.ts`

**Interfaces:**
- Produces (`lib/rooms.ts`): `Deps {store: RoomStore; youtube: Youtube; secret: string; now: () => number}`; constants `GUEST_STALE=75`, `HOST_TIMEOUT=300`, `ROOM_TTL_AFTER_CLOSE=300`, `MAX_QUEUE=300`, `PRESENCE_FRESH_SEC=10`, `MAX_CAS_RETRIES=12`; `roomKey(name: unknown): string` (`typeof === "string" ? name.trim().slice(0,40) : ""`), `validName(name: string): boolean`, `newRoom(key: string, password: PasswordHash, now: number): Room`, `decorated(item: QueueItem, viewer: string): PublicItem`, `queuedBy(room, viewer): number`, `guestsOnline(room, now): number`, `hostSessionValid(room, now): boolean`, `hostActive(room, now): boolean`, `effectivePlaying(room, now): boolean`, `publicState(room: Room, guest: GuestSession | null, now: number): PublicState`, `advance(room, now): void`, `closeRoom(room, reason, now): string`, `makeItem(info: VideoInfo, guest: GuestSession|null, now: number): QueueItem`, `guestNickname(body): string` (uses `cleanStr` from `lib/util.ts`; throws BadRequestError `"ใส่ชื่อเล่น 1–24 ตัวอักษร"`), `touchGuest(room, clientId, now): void`.
  - Also cookie/room auth glue: `cookieKey(room, prefix, cookieHeader): string`, `isHost(room, cookieHeader, session: string|null, now): boolean` (`null` = cookie only), `isAdmin(room, cookieHeader, now): boolean`, `guestKey(room, cookieHeader): string` (new cookie then legacy cookie with `legacy_cookie` flag), `guestSession(room, key, now): GuestSession|null`, `currentGuest(room, cookieHeader, now): GuestSession|null`, `requireStaff(room, cookieHeader, body, now): void` (throws `StaffRequiredError`), `participant(room, cookieHeader, body, now): {guest: GuestSession|null; staff: boolean}` (throws `RoomClosedError`/`GuestJoinRequiredError`/`StaffRequiredError`; exact order of `server.py._room_participant`).
  - `TxOutcome<R> = {write: true; room: Room; result: R} | {write: false; result: R}`; `transactRoom<R>(deps: Pick<Deps,"store"|"now">, key: string, fn: (row: RoomRow|null) => TxOutcome<R>|Promise<TxOutcome<R>>, maxRetries = MAX_CAS_RETRIES): Promise<R>` — read row; `await fn(row)`; no write → return result; write with null row → `insertRoom` (false = conflict); write with row → `updateRoom(key, row.version, room)` (false = conflict); on conflict retry after jittered delay (random 5–25 ms, skip sleep when `maxRetries` overridden to 0 for tests? implement `sleep` as injectable via optional 4th arg or `setTimeout` — tests can use real 5 ms); after `maxRetries` conflicts throw `BusyError`. `result` from the last attempt is returned only on success.
- Produces (`lib/cleanup.ts`): `createSweeper(deps: Pick<Deps,"store"|"now">, opts?: {minIntervalSec?: number}): () => Promise<void>` — throttled by closure `lastRun` (`now` epoch sec, default interval 60); lists expired host keys (< now-300) and CAS-closes each still-open expired room with `closeRoom(room,"timeout",now)`; deletes old closed keys (< now-300); `deleteRateHitsBefore(now - 40)`; swallows and `console.error`s store failures.

- [ ] Tests first (`tests/room-helpers.test.ts`): `roomKey` trims/slices/non-string → `""`; `validName` accepts `"ปาร์ตี้"`/`"A b"`, rejects empty, 41 chars, `a/b`, `a?b`, dot-only `"..."`, control char `"\u0001"`, lone surrogate `"\ud800"`; `publicState` shape/keys exactly (including `guests`, `hostActive`, `playback.playing` via `effectivePlaying`, `mine`), and JSON contains no `password`/`host_token_hash`/`admins`/`guest_sessions`/`seen`/`guest_invite`; `effectivePlaying` false when paused, host inactive (>45s), or `now - at >= 14`; `advance` sets `play_guard_until = now+8`, pops queue or clears `now`, resets `pos/at/dur`; `closeRoom` clears queue/now/sessions/admins/invite and bumps `seq` once (second call returns existing reason without bump); `makeItem` generates distinct `id`s and sets `by`/`nickname`/`at`; `guestNickname` rejects missing/empty/25-char (`numDur`/`cleanStr` are covered in `tests/util.test.ts`). Use local fixtures in the test file.
- [ ] Tests (`tests/room-helpers.test.ts`, transact): build deps as `{store, youtube: <minimal fake Youtube>, secret: "test-secret", now}` — no `createDeps` needed. No-write calls fn once; write with no row inserts; insert conflict retries and succeeds when a row appears; update conflict (wrapper store returning false once) calls fn twice and returns second result; all-attempts conflict throws `BusyError` (use `maxRetries = 2`); fn error propagates.
- [ ] Tests (`tests/cleanup.test.ts`): room open with `host_seen` 301s old → closed `"timeout"` and `seq` bumped, not deleted until 301s after close; room with fresh `host_seen` untouched; rate hits older than 40s removed; second call within 60s does no store work; store throwing from list is swallowed.
- [ ] Verify fail → implement → pass. Commit (`feat: add room domain helpers, CAS transaction and sweeper`).

### Task 6: QR, YouTube module and default deps factory

**Files:**
- Create: `lib/qr.ts`, `lib/youtube.ts`, `lib/deps.ts`
- Test: `tests/qr.test.ts`, `tests/youtube.test.ts`

**Interfaces:**
- Produces (`lib/qr.ts`): `qrSvg(data: string): Promise<string>` using `qrcode` `toString(data, {type:"svg", errorCorrectionLevel:"M", margin:4})`.
- Produces (`lib/youtube.ts`): `createYoutube(opts?: {apiKey?: string; fetchImpl?: typeof fetch; nowMs?: () => number}): Youtube` (all methods from the `Youtube` type in Task 2), plus exported pure helpers for tests: `extractVideoId(url: string): string|null`, `youtubeThumbnail(value: unknown, videoId: string): string`, `textOf(node: unknown): string`, `durationSecs(text: string): number|null`, `extractBalancedJson(text: string, startIndex: number): string|null`, `parseSearchHtml(html: string, limit?: number): YoutubeResult[]`, `parseWatchHtml(html: string, videoId: string): {ageRestricted: boolean|null; title: string; author: string; duration: number|null; thumb: string}`.
  - Port `yt_search`, `_watch_details`, `link_item`, `_api_age_ratings`, age cache (`null` TTL 30s, boolean TTL 1800s, max 1024 entries LRU), `_store/_cached_age_ratings`, probe wait (`watchWait` seconds, probes timeout 2s, abort leftover probes after wait, max concurrent probes `14 - reservedSlots`, pending dedupe map) and `youtube_thumbnail` exactly per `server.py`/spec. Always use `AbortSignal.timeout(ms)` (or an AbortController combined with caller signal) on fetch; inject `fetchImpl` so tests stub fetch. `nowMs` defaults to `Date.now`.
  - URL/headers/timeouts: search `https://www.youtube.com/results?search_query=` + form-encoded query, timeout 12s, headers `User-Agent` (same UA string as `server.py`), `Accept-Language: en-US,en;q=0.9`, `Cookie: CONSENT=YES+1`; watch `https://www.youtube.com/watch?v=<id>&hl=en`, headers `User-Agent`, `Accept-Language`, `Cookie: CONSENT=YES+1`, default timeout 12s, probe timeout 2s, read at most the first 2 MiB; oEmbed `https://www.youtube.com/oembed?format=json&url=` + `encodeURIComponent(watch url)`, timeout 10s; API `https://youtube.googleapis.com/youtube/v3/videos?part=contentDetails&id=<ids>&fields=items(id,contentDetails(duration,contentRating(ytRating)))`, header `X-Goog-Api-Key`, timeout 1.5s.
  - `linkItem`: oEmbed first, fill missing title/author/duration from `parseWatchHtml` result; failures ignored; fallback title `YouTube video ${videoId}`; thumb via `youtubeThumbnail`; art `thumb` without query with last path segment replaced by `hqdefault.jpg`.
- Produces (`lib/deps.ts`): `createDeps(config: Config, overrides?: {store?: RoomStore; youtube?: Youtube; now?: () => number}): Deps` — defaults: store `createSupabaseStore(createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {auth:{persistSession:false}}))`, youtube `createYoutube({apiKey: config.youtubeApiKey})`, now `() => Date.now() / 1000`; `secret: config.secret`.

- [ ] Tests (`tests/qr.test.ts`): `qrSvg("https://music.example/r/x#invite=abc")` resolves to a string starting with `<svg`/containing `</svg>`.
- [ ] Tests (`tests/youtube.test.ts`): `extractVideoId` for bare 11-char id, `watch?v=`, `youtu.be/`, `shorts/`, `embed/`, `live/`, `music.youtube.com/watch?v=` with extra params, non-YouTube/invalid → null; `durationSecs("1:02:03") === 3723`, `"0:00"` → null, `"abc"` → null; `youtubeThumbnail` keeps only `https://*.ytimg.com`/`https://img.youtube.com` URLs on default ports without credentials and falls back to `https://i.ytimg.com/vi/<id>/hqdefault.jpg` for `http://`, `//evil`, `https://evil.com`, >300 chars; `extractBalancedJson` handles braces/escaped quotes inside strings and returns null when unclosed; `parseSearchHtml` with a fixture containing two `videoRenderer`s (one with `simpleText`, one with `runs`, thumbnails, `lengthText`) returns 2 results in order with expected fields and skips invalid video ids/duplicates; `parseWatchHtml` fixtures: `og:restrictions:age` `18+` → `{ageRestricted:true}`, `playabilityStatus.status === "AGE_CHECK_REQUIRED"` / reason `"Sign in to confirm your age"` → true, `OK` → `ageRestricted:false` with title/author/duration/thumb, videoId mismatch → empty, and a response where the player JSON contains `"title":"a }; b"` parses correctly; `createYoutube` with stub `fetchImpl`: `isValidVideoId`, `search` returns parsed results, `videoAgeRatings` uses API batch when key set and stores cache (second call does no fetch), API failure falls through to watch probe, probe result cached for non-restricted, `linkItem` uses oEmbed then watch fallback when oEmbed throws or lacks duration; `linkItem` with all fetches failing returns `{videoId, title:"YouTube video <id>", author:"", duration:null, thumb:<default>, art:<hqdefault>}`; age probe hanging beyond `watchWait` returns within ~`watchWait` and aborts (stub fetch rejects on abort).
- [ ] Verify fail → implement → pass. Add `tests/deps.test.ts` (or cases in `tests/store.test.ts`): `createDeps(loadConfig({...required env...}))` returns object with `secret` set and function `now`/store/youtube present without calling Supabase or YouTube. Commit (`feat: add QR, YouTube port and deps factory`).

### Task 7: Room state, guest, host and admin operations

**Files:**
- Modify: `lib/rooms.ts` (add operation section + `ReqCtx`, `Deps` exports)
- Test: `tests/rooms-guest-host.test.ts` (+ small `tests/helpers.ts` building `ReqCtx` with `createMemoryStore`, fake `Youtube`, fixed/controllable clock, `publicUrl: "https://music.example"`)

**Interfaces:**
- Produces in `lib/rooms.ts`: `ReqCtx {deps: Deps; cookieHeader: string|null; originHeader: string|null; publicUrl: string}`; operations (all take normalized/raw key as stated):
  - `getRoomState(req, key, hostSession: string|null): Promise<ApiResult>` (`GET /wm/room` with `key = roomKey(query.room)`; CAS-transacted full port of `_room_state`, incl. host-seen refresh when valid host and `now - host_seen > PRESENCE_FRESH_SEC`, guest `seen` refresh when missing or `now - seen > PRESENCE_FRESH_SEC`, legacy guest cookie migration cookies exactly as Python, `admin` field in body)
  - `searchSongs(req, key, q): Promise<ApiResult>` (`GET /wm/search`; guest-required participant check with `{}`; `q.trim().slice(0,200)`; age-filter `!== true`; `storeMeta` each result)
  - `joinGuest(req, key, body)`, `renameGuest(req, key, body)`, `leaveGuest(req, key)`
  - `claimHost(req, body)`, `adminLogin(req, key, body)`, `adminLogout(req, key)`, `adminCheck(req, key)`, `hostCheck(req, key, hostSession)`, `hostInvite(req, key, hostSession)`
  - `Auth`: exported predicate `guestUsernameKey` not needed; tests derive cookie values via `cookieName` + `authCookie` inputs.
- [ ] Tests (`tests/rooms-guest-host.test.ts`) — cover every branch with exact status/body/cookies:
  - claim: invalid room name → 400; empty password → 400; creates room with `hostSession` + 43-char cookie, body `{room, cmdSeq:0, hostSession, created:true, joinUrl:"https://music.example/r/<encoded>"}`, row asserts `password.salt/hash` hex, `host_token_hash === hashToken(raw)`, `admins {}`; wrong password on existing → 403 `{error:"รหัสห้องไม่ถูกต้อง"}` and after 5 failures → 429 `{error:"ลองอีกครั้งในอีกสักครู่"}` even with right password; existing active host → 409 `{error:"ห้องนี้มีจอใหญ่อยู่แล้ว"}`; `force:true` takes over (new session/token, admins cleared); claim on closed room creates fresh room (`created:true`, queue cleared); host_seen stale >45s allows takeover without force.
  - admin: login wrong pw → 403 + rate hit; correct → 200 `{ok:true}` + admin cookie with exact attrs; second login revokes first token; `adminCheck` 200/401 (room missing → 401, closed → 410); logout removes only that admin key, always clears `__Host-wma_…` cookie (`Max-Age=0`), missing room still 200.
  - guest join: by PIN after `hostInvite` (pin is 6 digits, qr base64 decodes to `<svg`, invite ciphertext decrypts to pin, URL `https://music.example/r/<key>#invite=<cipher>`; uses `originHeader` when present); by invite; wrong/invalid invite → 403 `{error:"คำเชิญไม่ถูกต้องหรือหมดอายุแล้ว", code:"invalid_invite"}`; wrong pin (5x) → 403 `{error:"รหัสเข้าห้องไม่ถูกต้อง"}` then 429; existing guest re-join returns `{nickname}` without new cookie; nickname missing/empty/25 chars → 400 `"ใส่ชื่อเล่น 1–24 ตัวอักษร"`; cookie is `__Host-wmg_…` 43-char token, row stores only `hashToken(token)` with `expires_at = now+14d`; join closed → 410.
  - rename: updates guest nickname and `nickname` on that guest's queue items and `now` item only; no guest → 401 join_required; closed → 410. leave: removes guest session + `seen[id]`, bumps seq, clears all three cookies; legacy guest cookie accepted while `legacy_cookie` flag set; malformed room name → 404.
  - getRoomState: no cookie → 401 `{error:"กรุณาเข้าห้องก่อน", code:"join_required"}`; missing room → 404; closed → 410 with reason; guest gets state + `admin:false`, `seen` refreshed only when stale >10s (assert version unchanged on second poll within 10s, changed after 11s); legacy guest cookie migration: first call without new cookie returns pre-set `Set-Cookie` for new `__Host-wmg_…` + cleared legacy, next call with new cookie removes `legacy_cookie` and sets no migration cookies; admin cookie can read without guest cookie (`admin:true`); host cookie + `hostSession` gets state, refreshes `host_seen` when stale >10s; host cookie without `hostSession` in query gets state when admin/host; invalid `hostSession` → 401 `{error:"ไม่ใช่จอใหญ่ของห้องนี้"}`; expired guest session cookie → 401.
  - hostCheck: valid → `{ok:true, cmdSeq, hostSession}` and host_seen updated; invalid session/cookie → 401; missing → 404; closed → 410. hostInvite: non-host → 401 `{error:"ไม่ใช่จอใหญ่ของห้องนี้"}`; second call returns same pin/ciphertext.
- [ ] Verify fail → implement → pass. Commit (`feat: add room, guest, host and admin operations`).

### Task 8: Queue, playback and staff operations

**Files:**
- Modify: `lib/rooms.ts`
- Test: `tests/rooms-queue.test.ts`

**Interfaces:**
- Produces: `addSong(req, key, body)`, `removeSong(req, key, body)`, `skipSong(req, key, body)`, `moveSong(req, key, body)`, `clearQueue(req, key, body)`, `setAccepting(req, key, body)`, `setSongLimit(req, key, body)`, `sendCmd(req, key, body)`, `updatePlayback(req, key, body)`, `closeRoomAsStaff(req, key, body)` — all `(req: ReqCtx, key: string, body: Record<string, unknown>) => Promise<ApiResult>`.

- [ ] Tests (`tests/rooms-queue.test.ts`):
  - add: link URL and bare `videoId` both accepted; bad URL/no id → 400 `{error:"ไม่รู้จักลิงก์ YouTube นี้"}` / `"ไม่มีเพลงให้เพิ่ม"`; age-restricted (`videoAgeRatings` true) → 422 `{error:"ไม่สามารถเพิ่มวิดีโอนี้ได้ เนื่องจากถูกจำกัดอายุ", code:"age_restricted"}` before any write; accepting=false guest → 403 `"ห้องปิดรับเพลงชั่วคราว"` but staff (`role:"admin"` with admin cookie) allowed; no guest cookie → 401 join_required; staff role without creds → 403 staff_required; queue empty + host active + `now null` puts item in `now` (`seq` bumped, `pos:0`) and response `{item, pos:0}`; otherwise queues and `pos = queue.length`; song limit per guest → 409 `"คุณมีเพลงรอในคิวถึงลิมิตแล้ว"` (staff bypasses); 300-item queue → 413 `{error:"คิวเต็มแล้ว"}`; uncached video calls `youtube.linkItem` and merges metadata with body fallback (`title`/`author` truncated 200/100, duration via `numDur`), cached metadata skips `linkItem`; `linkItem` rejecting still queues item with body metadata and default title `"YouTube video <id>"`; conflict injection (store wrapper failing first `updateRoom`) retries and queue ends with exactly one new item; guest rename after add not relevant; `guest` auth re-check after slow age check (room closed during `videoAgeRatings` → 410, no write).
  - remove/skip: guest removes only own (`mine`/`by`) else 403 `"ลบได้เฉพาะเพลงของตัวเองเท่านั้น"`; missing id → 404 `"ไม่พบเพลงนี้ในคิว"`; staff removes any; skip own or staff; skip not-now id → 409 `"เพลงนั้นไม่ได้กำลังเล่น"`; no now → 400 `"ยังไม่มีเพลงกำลังเล่นอยู่"`; non-owner guest skip → 403 `"ข้ามได้เฉพาะเจ้าของเพลง จอใหญ่ หรือผู้ดูแลเท่านั้น"`; skip advances and bumps; response body is full `public_state` (with `admin` when guest).
  - move: staff only (guest → 403 staff_required), `up` at top stays, `down` at bottom stays, unknown id → 404; clear empties only queue; accepting sets bool from `on` default true and bumps; song-limit: non-int/negative/`"5"`/`2**53` → 400 `"ใส่จำนวนเต็มตั้งแต่ 0 ขึ้นไป"`, valid change bumps and returns `{songLimit, seq}`, same value no write; cmd unknown action → 400 `"ไม่รู้จักคำสั่งนี้"`, each valid action sets `cmd`, increments `cmd_seq`, bumps; close as staff sets closed `"admin"`, clears everything.
  - updatePlayback: unauthorized/missing room → 401 `"ไม่ใช่จอใหญ่ของห้องนี้"`, closed → 410; valid position report updates `pos/at/dur/host_seen` without bumping `seq` (version increments); `playing` control report with `revision = current+1` updates `playing` and `playback_revision`, bumps; lower/equal control revision ignored (no playback change, still ok); non-control report with wrong revision ignored; report for different `id` ignored; malformed revision (`-1`, `"1"`, float) or non-finite pos/dur or negative dur → 400 `"ข้อมูลการเล่นไม่ถูกต้อง"`; seek jump (`|incoming - expected| > 2.5`) bumps; transient pause within `play_guard_until` and pos<3 does not set `playing=false`; `fullscreen` toggles and bumps on change; `error:true` sets `last_skip {at: now}` and bumps; `ended:true` advances queue; restored room with `host_seen` in future etc. not needed.
- [ ] Verify fail → implement → pass. Commit (`feat: add queue, playback and staff operations`).

### Task 9: API dispatch layer and route handler

**Files:**
- Create: `lib/api.ts`, `app/wm/[...path]/route.ts`
- Test: `tests/api.test.ts`

**Interfaces:**
- Produces (`lib/api.ts`): `ApiApp {deps: Deps; publicUrlOverride?: string; sweep?: () => Promise<void>}`, `handleGet(request: Request, segments: string[], app: ApiApp): Promise<Response>`, `handlePost(request: Request, segments: string[], app: ApiApp): Promise<Response>`. Uses `publicUrl = app.publicUrlOverride || new URL(request.url).origin`; runs `app.sweep?.()` after handling (errors swallowed); maps errors: `ApiError → status/body`, `BadRequestError → 400 {error: message}`, `RoomClosedError → 410 {error:"ห้องนี้ถูกปิดแล้ว", reason}`, `GuestJoinRequiredError → 401 {error:"กรุณาเข้าห้องก่อน", code:"join_required"}`, `StaffRequiredError → 403 {error:"เฉพาะจอใหญ่หรือผู้ดูแลเท่านั้น", code:"staff_required"}`, `RoomNotFoundError → 404 {error:"ไม่พบห้องชื่อนี้", code:"room_missing"}`, `BusyError → 503 {error:"ลองอีกครั้งในอีกสักครู่"}`, anything else `console.error` + 500 `{error:"เกิดข้อผิดพลาด"}`.
- Produces (`app/wm/[...path]/route.ts`): `runtime = "nodejs"`, `maxDuration = 60`; lazy `getApp()` from `loadConfig()`/`createDeps(config)` + `createSweeper(deps)`; `GET`/`POST` parse `(await context.params).path ?? []` and delegate to `handleGet`/`handlePost`. Route handlers must work as `Request` → `Response` (typed with Next's `Request`/context signature for the installed Next version).

- [ ] Dispatch tables: GET `health` → 200 `{ok:true}`, `qr.svg` (query `data` trimmed to 600 chars defaulting to `publicUrl`, SVG response `image/svg+xml; charset=utf-8` or plain `image/svg+xml` matching Python, no-store), `search`, `room`, `admin/check`, `host/check`; POST first `isSameOrigin(request, new URL(publicUrl).origin)` → 403 `{error:"ไม่อนุญาตคำขอจากเว็บไซต์อื่น"}`, then `readJsonBody`, then `guest/join`, `guest/nickname`, `guest/leave`, `add`, `remove`, `skip`, `host/claim`, `admin/login`, `host/invite`, `host/move`, `host/clear`, `host/pos`, `host/accepting`, `host/song-limit`, `host/cmd`, `admin/logout`, `admin/close`; unknown → 404 `{error:"not found"}`. Use `roomKey(...)` for POST keys before calling ops except `claimHost` (raw body) — match `server.py`'s argument expressions.
- [ ] Tests (`tests/api.test.ts`): use `new Request("https://music.example/wm/...", {method, headers, body})` + memory store + fake youtube + `createSweeper` (or no-op sweep): GET health/qr (SVG body, default data uses origin when no override)/room/unknown 404/`/wm/events` → 404; POST cross-origin (`Origin: https://evil.example`) → 403 before reading body, bad content-type → 415, oversized → 413, invalid JSON → 400, array body → 400; full flow with cookies: claim (Set-Cookie extracted) → invite → join (cookie) → add → room poll shows queue and sets `admin:false`; admin login → cmd/close as admin; error mapping for staff_required/room_missing/closed/join_required (trigger via API calls); sweep stub called on both GET and POST even on errors; 500 handler logs and returns `{error:"เกิดข้อผิดพลาด"}` (inject throwing store).
- [ ] Verify fail → implement → run `npx vitest run tests/api.test.ts` + `npm run build` → pass (build must not fail on route types). Commit (`feat: add API dispatch and /wm route handler`).

### Task 10: Frontend polling and legacy host-presence patch

**Files:**
- Modify: `public/guest.js` (lines ~639–698 and `stopRoomStream` usages ~449, ~554), `public/host.js` (lines ~14, 162–257, 266–268, `start()` ~1185), `server.py` (`_room_state`, around lines 1478–1506)
- No new files.

**Interfaces:**
- Guest: keep function name `connect()` and `stopRoomStream()`; no `EventSource`/`es` variable (replace with timer + in-flight flag, cleared in `stopRoomStream`). Poll `GET /wm/room?room=<encoded>` with `cache: "no-store"` every 2000 ms after an immediate first call; ignore overlapping ticks; response handling equals old SSE state listener + `onerror` behavior: 404/410 → `showRoomEnd(r)` (guest) / existing handling, 401 → `showAccess("กรุณาเข้าห้องก่อน")` unless `r.code === "join_required"`; 200 → if `state.closed` `showClosed(state.closed)` else set `S`, `nickname = state.nickname || nickname`, `if (!!adminSession !== state.admin) setAdmin(state.admin) else render()`; network errors ignored (next tick retries); never poll after `closed`/`leaving`/`showClosed`/`showAccess`.
- Host: keep `connect()` as start of polling; replace `es` with timer id; poll `GET /wm/room?room=<encoded>&hostSession=<encoded>` every 1500 ms, immediate first call; 200 → `if (S.closed) showClosed(S.closed)` else `S = state; hostSessionEstablished = true;` clear satisfied `playbackIntent` (`playbackIntent && (playbackIntent.id !== S.now?.id || playbackIntent.revision <= S.playback.revision)` → null); `render(); handleCmd(); syncPlayer();`; 401 → `handleHostSessionStatus(401, j?.reason, hostSession)`; 404/410 → `showClosed(status===404 ? "missing" : j?.reason || "missing")`; other/network errors ignored. `connect()` need not fetch state separately (first poll returns it) and must not call `/wm/events`. `returnToGate` stops the polling timer; `scheduleReconnect` may be removed if unused. Any place calling `es.close()` must stop the timer instead.
- `server.py` `_room_state`: inside the existing `with room["cond"]:`, after the host-session validity check, if `host_session is not None and self._is_host(room, host_session)` set `room["host_seen"] = time.time()` (so idle legacy rooms polled by the new `host.js` stay alive). No other Python changes.

- [ ] Apply edits. Verify `node --check public/guest.js` and `node --check public/host.js` pass; `grep -n "EventSource" public/guest.js public/host.js` returns nothing; `npm run build` passes.
- [ ] Manual reasoning check against spec's polling steps (guest: initial enterRoom then connect poll; close/leave stop timer; host: claim/verify existing flows still call `connect()`). Run `npm start`, fetch `/r/x` and confirm it serves the edited `guest.js` at `/guest.js` containing `/wm/room` polling.
- [ ] Commit (`feat: poll room state instead of SSE and keep legacy host alive`).

### Task 11: README, env example and final verification

**Files:**
- Create: `.env.example`
- Modify: `README.md` (English + Thai sections: requirements/setup/deploy, env table, layout, note legacy `server.py`; remove claims that SSE/rooms.json/Fernet/Caddy are required for the Vercel app; keep security notes accurate)

**Interfaces:**
- `.env.example` lists `SUPABASE_URL=`, `SUPABASE_SERVICE_ROLE_KEY=`, `WATERMUSIC_SECRET=` (generate with `openssl rand -hex 32`), optional `WATERMUSIC_YOUTUBE_API_KEY=`, `WATERMUSIC_PUBLIC_URL=`.
- README covers: run `supabase/schema.sql` in Supabase SQL editor; `npm install`; copy `.env.example` → `.env.local`; `npm run dev`; `npm test`; `npm run build`; deploy on Vercel (import repo or `vercel`) with the three required env vars; `WATERMUSIC_SECRET` must stay stable or existing QR invites become invalid; polling cadence; `WATERMUSIC_PUBLIC_URL` optional override (must match browser origin when set, used for links/QR); manual post-deploy smoke checklist.

- [ ] Update docs; ensure README's English and Thai env tables match `lib/config.ts` exactly.
- [ ] Final verification: `npm test` (all suites pass), `npm run build` (passes), `node --check` on both JS files, `git status` clean except intended files. Commit (`docs: document Vercel + Supabase deployment`).

---

## Self-review notes (done while writing)

- Spec coverage: architecture/layout (Tasks 1, 4, 9); data model/CAS/cleanup/rate limiting (Tasks 4, 5, 7, 8); API + adaptations 1–6 (Tasks 5–9, 10 for legacy patch); frontend polling (Task 10); env/README/tests (Tasks 2, 11). Non-goals left untouched.
- Intentional omissions/adaptations carried into tasks: transient pause guard and seek/revision logic (Task 8), content-length no longer required (Task 2), invite AES-GCM (Task 3), presence freshness 10s (Tasks 5, 7), `maxDuration=60`, retries 12.
- Unverifiable here: live Supabase SQL/Store round-trip, browser polling behavior against a real deployment, legacy `server.py` patch (no Python installed). These stay listed as deploy-time smoke checks.
