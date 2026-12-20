<p align="center">
  <img src="logo.svg" alt="WaterMusic" width="480">
</p>

> **Language:** [English](#english) · [ภาษาไทย](#ภาษาไทย)

> **หมายเหตุ:** โปรเจกต์นี้พัฒนาด้วย AI ทั้งหมด  
> **Note:** This project was developed entirely using AI.

A Music Shooter-style collaborative music system: display the **main screen** on a TV or laptop, let everyone **scan the QR code** with their phones, and add YouTube songs to a shared queue in real time.

This branch runs on **Next.js (App Router, TypeScript) + Firebase Cloud Firestore** and deploys to **Vercel**. The original single-file Python server (`server.py`) is kept for self-hosting.

---

<a name="english"></a>
## English

### Features

| Feature | Detail |
| --- | --- |
| **Big screen (host)** | Shows the currently playing video + a live queue on the side, with a giant QR code to scan |
| **Guest page** | Paste a YouTube link or search by name → instantly queued |
| **Admin remote control** | Pause/play, skip, restart, volume, reorder, limit songs per listener, clear, close the room — from any device |
| **Live updates** | The pages poll room state: guests every 2 s, the big screen every 1.5 s |
| **Auto-advance** | Plays the queue in order; skips unplayable videos automatically |
| **Security** | Salted scrypt passwords, AES-256-GCM encrypted QR invites, SHA-256 session tokens, role-specific HttpOnly cookies, rate-limited sign-in, Firestore locked to server access |
| **Multilingual UI** | Thai / English, switchable in-app (auto-translated) |

### URLs

| URL | What it is |
| --- | --- |
| `/` | Landing page — enter a room key (or scan the QR on the big screen) |
| `/r/<key>` | **Guest page** — shoot songs into the queue |
| `/host/<key>` | **Big screen** — claim the room with its password, play videos, show the QR |

### Requirements

- Node.js **20.9+** and npm (developed on Node 26)
- A **Firebase** project with **Cloud Firestore** enabled in Native mode
- A **Vercel** account or the Vercel CLI for deployment (any Node host works)
- Optional: Python 3.10+ only if you also want to run the legacy `server.py`

### Firebase setup

1. Create or select a project in the [Firebase console](https://console.firebase.google.com/).
2. Enable **Cloud Firestore** in **Native mode** (no schema or composite indexes are needed; Firestore creates collections on first write and indexes single fields automatically).
3. Create a service account key: **Project settings → Service accounts → Generate new private key**. Map its fields to the server environment variables:
   - `project_id` → `FIREBASE_PROJECT_ID`
   - `client_email` → `FIREBASE_CLIENT_EMAIL`
   - `private_key` → `FIREBASE_PRIVATE_KEY` (paste on one line keeping the literal `\n` escapes; surrounding double quotes are stripped)
4. Publish the Firestore rules from `firestore.rules` (Firebase console **Rules** tab, or `firebase deploy --only firestore:rules`). The rules deny all direct browser/client access; only the server-side Admin SDK (which bypasses rules) reads and writes data.

### Environment variables

Copy `.env.example` to `.env.local` and fill it in. All variables are **server-only** — never prefix them with `NEXT_PUBLIC_`.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `FIREBASE_PROJECT_ID` | yes | — | Service account `project_id` |
| `FIREBASE_CLIENT_EMAIL` | yes | — | Service account `client_email` |
| `FIREBASE_PRIVATE_KEY` | yes | — | Service account `private_key`; literal `\n` escapes are converted to newlines and one pair of surrounding double quotes is stripped |
| `WATERMUSIC_SECRET` | yes | — | Secret for encrypting guest invite PINs (generate with `openssl rand -hex 32`). **Keep it stable:** changing it invalidates existing QR invites. |
| `WATERMUSIC_YOUTUBE_API_KEY` | no | empty | Server-side YouTube Data API key for batch age checks. When unset, WaterMusic checks public video metadata. |
| `WATERMUSIC_PUBLIC_URL` | no | empty (request origin) | Override the public origin used for join links and QR codes (e.g. `https://music.example.com`). When set it must match the browser origin, because POST requests are checked against it. Leave empty on Vercel to use the incoming request origin. |

### Install & run locally

```bash
git clone https://github.com/your-username/WaterMusic.git
cd WaterMusic
npm install
cp .env.example .env.local   # then fill in the values above
npm run dev                  # http://localhost:3000
```

Checks:

```bash
npm test          # Vitest suites
npm run build     # production build
```

### Deploy to Vercel

1. Import the repository in Vercel (or run `vercel`).
2. Add the four required environment variables (`FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `WATERMUSIC_SECRET`) to the project; optionally add `WATERMUSIC_YOUTUBE_API_KEY` and `WATERMUSIC_PUBLIC_URL`.
3. Deploy. Vercel serves the App Router pages and the `/wm/*` API route (`maxDuration = 60`; `/wm/add` fetches YouTube metadata inline within that budget).

There are no background workers, no SSE endpoint (`/wm/events` returns 404), and no `rooms.json` or database migration: expired rooms and rate-limit documents are cleaned up opportunistically (at most about once per 60 s) while handling requests.

### How to use

#### 1. Big screen (Host)
1. Open `https://your-domain/host/<room-name>` on the TV/laptop that will show the video.
2. Enter a **room name** (e.g. `party`) and a **password** (used to take the screen back or log in as admin) → press **Open room**.
3. A QR code, join URL, and six-digit guest PIN appear on screen. Keep them visible for your guests.

#### 2. Guest (phone)
1. Scan the QR code and enter a nickname, or type the room name and enter both a nickname and the guest PIN.
2. **Paste a YouTube link** to add it, or **type a song name** and tap a search result.
   Videos that YouTube confirms are age-restricted are hidden from search and cannot be added.
3. Your own songs can be removed or skipped; everyone's songs play in the order they were added.
4. Use **⋮** beside the room name to change language, change your nickname, or leave the room.

#### 3. Admin (remote control)
1. On the guest page, tap **Admin** and enter the **room password**.
2. Use the control bar to pause/play, skip, adjust volume, reorder or clear the queue, or close the room entirely.
3. Choose **Song limit per listener** on either the Host or Admin controls to set how many songs each listener can have waiting. The song currently playing does not count. `0` (the default) means unlimited per listener; the room still holds at most 300 waiting songs.

> If the big screen stops polling for more than 5 minutes, the room closes itself (checked during request-driven cleanup).

### API (prefix `/wm`)

POST requests use JSON from the site's own origin (up to 16 KiB). API sessions use cookies. For shared queue and staff actions, send `role: "host"` or `role: "admin"`; Host actions also include the `hostSession` generation from claim/check. This ID pins the request to the current big screen and cannot authenticate on its own. Browser pages poll `GET /wm/room` instead of subscribing to events; `/wm/events` no longer exists.

- `GET  /wm/health` — `{ok: true}`
- `GET  /wm/qr.svg?data=…` — QR code (SVG)
- `GET  /wm/search?room=…&q=…` — YouTube search results for joined guests
- `GET  /wm/room?room=…&hostSession=…` — room state (`hostSession` is required only when polling as the host; 401 = join required, or `{error:"ไม่ใช่จอใหญ่ของห้องนี้"}` when a supplied `hostSession` is stale/invalid; 404 = not found, 410 = closed)
- `POST /wm/guest/join` `{room, nickname, pin | invite}` — join and receive a guest session cookie
- `POST /wm/guest/nickname` `{room, nickname}` / `POST /wm/guest/leave` `{room}` — manage the guest session
- `POST /wm/add` `{room, role, url | videoId}` — add a song (role defaults to `guest`)
- `POST /wm/remove` / `POST /wm/skip` — remove/skip a song
- `POST /wm/host/claim` `{room, password, force}` — claim the big screen (creates the room)
- `POST /wm/host/invite` `{room, hostSession}` — get the guest PIN and QR as the authenticated host
- `POST /wm/host/song-limit` `{room, role, limit}` — set the waiting-song limit per listener (Host or Admin)
- `POST /wm/host/move|clear|pos|accepting|cmd` — queue tools, accepting toggle, playback sync/commands
- `GET  /wm/host/check?room=…` — verify a big-screen cookie and obtain the current `hostSession`
- `POST /wm/admin/login` `{room, password}` / `POST /wm/admin/logout` `{room}` — start or revoke an Admin session
- `POST /wm/admin/close` `{room, role}` — close the room as Host or Admin

### Project layout

```
WaterMusic/
├── app/
│   └── wm/[...path]/route.ts   # /wm/* route handler (Node runtime, maxDuration 60)
├── lib/
│   ├── api.ts                  # GET/POST dispatch + error mapping
│   ├── auth.ts                 # scrypt passwords, tokens, cookies, invite encryption
│   ├── cleanup.ts              # opportunistic sweep (throttled ~60 s)
│   ├── config.ts               # server env parsing
│   ├── deps.ts                 # Firebase / YouTube / clock wiring
│   ├── firebase-store.ts       # Firestore rooms + rate limits with CAS transactions
│   ├── rooms.ts                # room model and all operations
│   ├── store.ts                # RoomStore interface + in-memory store for tests
│   ├── youtube.ts              # YouTube search/metadata/age checks
│   ├── qr.ts                   # QR SVG
│   └── types.ts, errors.ts, http.ts, util.ts
├── tests/                      # Vitest suites (memory store + fake YouTube)
├── public/                     # existing static frontend (guest/host now poll)
├── firestore.rules             # deny all client access (Admin SDK bypasses rules)
├── next.config.ts              # rewrites for /, /r/:room, /host/:room + CSP/cache headers
├── .env.example
├── server.py                   # legacy single-file Python server (self-hosting)
├── requirements.txt            # legacy Python server dependencies
└── README.md, LICENSE
```

No `rooms.json` data is migrated to Firestore; the legacy `server.py` still uses its own encrypted `rooms.json` under `$XDG_STATE_HOME/watermusic/`.

### Security notes
- Room passwords are stored only as **salted scrypt hashes** (`N=16384, r=8, p=1`, 64-byte key) — never in plain text.
- Host, Admin, and Guest credentials stay in separate **Secure, HttpOnly, SameSite=Strict** cookies and expire server-side after 14 days. Only SHA-256 token hashes are kept server-side. Guest/Admin logout and Host takeover revoke the affected credentials.
- Guest invite PINs are stored encrypted with **AES-256-GCM** using `WATERMUSIC_SECRET`; the invite is a shareable token in the QR/link and the six-digit PIN is used for manual entry.
- Brute-force protection: 5 failed password attempts within 40 seconds locks the room's password field briefly (counted globally across the room's clients, not per-IP). The same limit applies to guest PIN attempts.
- Firebase Admin credentials, `WATERMUSIC_SECRET`, and the YouTube API key are used only on the server. `firestore.rules` denies all direct client reads and writes.
- The browser's content policy restricts executable scripts, images, and frames to the app and the YouTube resources it needs. YouTube playback still connects to YouTube.
- `public_state` never exposes password hashes, session tokens, the invite, or presence timestamps.

### Post-deploy smoke checklist
These cannot be fully verified without a live deployment; run them once after deploying:
1. Open `/host/<room>` with a new room name and password → a QR code and six-digit PIN appear.
2. Open the join link on a phone, scan the QR (or enter the PIN), join with a nickname → the guest appears on the host screen within a few seconds.
3. Add a YouTube link from the guest page → the song appears in the queue / starts playing on the host screen.
4. On another browser/tab, open `/host/<room>`, confirm the "big screen already exists" takeover flow, then take over with `force`.
5. Log in as Admin from the guest page, pause/skip/change limit/close the room; confirm guests see the closed state.
6. Leave the big screen idle more than 5 minutes → the room closes (timeout) and is removed after about another 5 minutes.
7. Confirm `/wm/events` returns 404 and direct Firestore REST/client access is denied by the published rules.

### License
Released under the [GNU General Public License v3.0](./LICENSE) (SPDX: `GPL-3.0-or-later`) — see the full [`LICENSE`](./LICENSE) file in this repository.

### Legacy Python server (self-hosting)

`server.py`, `requirements.txt`, and the original Python environment variables below remain in the repository for self-hosting without Vercel/Firebase. They do not apply to the Next.js app.

| Variable | Default | Meaning |
| --- | --- | --- |
| `WATERMUSIC_HOST` | `127.0.0.1` | Bind address |
| `WATERMUSIC_PORT` | `8080` | Bind port |
| `WATERMUSIC_PUBLIC_URL` | `http://localhost:<port>` | Browser-facing HTTPS origin |
| `WATERMUSIC_BASE` | empty | Optional path prefix for join links |
| `WATERMUSIC_YOUTUBE_API_KEY` | unset | Server-side YouTube Data API key |

Run `pip install -r requirements.txt` and `WATERMUSIC_PUBLIC_URL=https://music.example.com python3 server.py` behind an HTTPS reverse proxy (for example Caddy). The legacy server stores an encrypted `rooms.json` and keys under `$XDG_STATE_HOME/watermusic/`. Its `_room_state` was patched so polling by the new `host.js` refreshes `host_seen`; the new polling frontend works with it.

---

<a name="ภาษาไทย"></a>
## ภาษาไทย (Thai)

ระบบเปิดเพลงร่วมกันสไตล์ Music Shooter โดยเปิด **หน้าจอหลัก** บนทีวีหรือแล็ปท็อป ให้ทุกคนใช้มือถือ **สแกน QR Code** เพื่อเพิ่มเพลงจาก YouTube เข้าคิวเพลงร่วมกันแบบเรียลไทม์

เวอร์ชันนี้ทำงานบน **Next.js (App Router, TypeScript) + Firebase Cloud Firestore** และขึ้นระบบได้บน **Vercel** ส่วนเซิร์ฟเวอร์ Python ไฟล์เดียวเดิม (`server.py`) ยังคงเก็บไว้สำหรับโฮสต์เอง

### คุณสมบัติ

| คุณสมบัติ | รายละเอียด |
| --- | --- |
| **จอใหญ่ (host)** | แสดงวิดีโอที่กำลังเล่น + คิวสดด้านข้าง พร้อม QR ใหญ่ให้สแกน |
| **หน้าผู้ฟัง (guest)** | วางลิงก์ YouTube หรือพิมพ์ชื่อเพลง → เข้าคิวทันที |
| **รีโมทผู้ดูแล (admin)** | หยุด/เล่น, ข้าม, เริ่มใหม่, เสียง, จัดลำดับ, จำกัดเพลงต่อคน, ล้างคิว, ปิดห้อง — สั่งได้จากทุกเครื่อง |
| **อัปเดตสด** | หน้าเว็บดึงสถานะห้องเป็นระยะ: ผู้ฟังทุก 2 วินาที จอใหญ่ทุก 1.5 วินาที |
| **เล่นอัตโนมัติ** | เล่นตามลำดับคิว ข้ามเพลงที่เล่นไม่ได้อัตโนมัติ |
| **ความปลอดภัย** | แฮชรหัสผ่านด้วย salt + scrypt, เข้ารหัสคำเชิญ QR ด้วย AES-256-GCM, เก็บโทเคนเป็น SHA-256, คุกกี้ HttpOnly แยกตามบทบาท, จำกัดการลองรหัส, ล็อก Firestore ให้เข้าถึงได้จากฝั่งเซิร์ฟเวอร์เท่านั้น |
| **2 ภาษา** | ไทย/อังกฤษ สลับได้ในแอป (แปลอัตโนมัติ) |

### ที่อยู่เว็บ (URL)

| URL | คืออะไร |
| --- | --- |
| `/` | หน้าแรก — ใส่ชื่อห้อง (หรือสแกน QR จากจอใหญ่) |
| `/r/<ชื่อห้อง>` | **หน้าผู้ฟัง** — เพิ่มเพลงเข้าคิว |
| `/host/<ชื่อห้อง>` | **จอใหญ่** — ยึดห้องด้วยรหัสผ่าน เล่นวิดีโอ แสดง QR |

### ความต้องการ (Requirements)

- Node.js **20.9+** และ npm (พัฒนาและทดสอบบน Node 26)
- โปรเจกต์ **Firebase** ที่เปิดใช้ **Cloud Firestore** ในโหมด Native
- บัญชี **Vercel** หรือ Vercel CLI สำหรับ deploy (หรือโฮสต์ Node อื่นก็ได้)
- ไม่บังคับ: Python 3.10+ เฉพาะกรณีต้องการรัน `server.py` เดิมด้วย

### ตั้งค่า Firebase

1. สร้างหรือเลือกโปรเจกต์ใน [Firebase console](https://console.firebase.google.com/)
2. เปิดใช้ **Cloud Firestore** ในโหมด **Native** (ไม่ต้องสร้าง schema หรือ composite index เอง Firestore จะสร้าง collection เมื่อมีการเขียนครั้งแรกและสร้าง single-field index ให้อัตโนมัติ)
3. สร้าง service account key ที่ **Project settings → Service accounts → Generate new private key** แล้วจับคู่ค่ากับตัวแปรสภาพแวดล้อมฝั่งเซิร์ฟเวอร์:
   - `project_id` → `FIREBASE_PROJECT_ID`
   - `client_email` → `FIREBASE_CLIENT_EMAIL`
   - `private_key` → `FIREBASE_PRIVATE_KEY` (วางในบรรทัดเดียวโดยคง `\n` ไว้ และเครื่องหมายคำพูดคู่รอบค่าจะถูกลบออกให้)
4. เผยแพร่กฎจาก `firestore.rules` (แท็บ **Rules** ใน Firebase console หรือ `firebase deploy --only firestore:rules`) กฎนี้ปฏิเสธการเข้าถึงจากเบราว์เซอร์/ไคลเอนต์ทั้งหมด มีเพียง Admin SDK ฝั่งเซิร์ฟเวอร์ (ซึ่งข้ามกฎได้) ที่อ่านและเขียนข้อมูล

### ตัวแปรสภาพแวดล้อม

คัดลอก `.env.example` เป็น `.env.local` แล้วกรอกค่า ตัวแปรทั้งหมดเป็น **ฝั่งเซิร์ฟเวอร์เท่านั้น** — ห้ามใส่คำนำหน้า `NEXT_PUBLIC_`

| ตัวแปร | จำเป็น | ค่าเริ่มต้น | ความหมาย |
| --- | --- | --- | --- |
| `FIREBASE_PROJECT_ID` | ใช่ | — | Service account `project_id` |
| `FIREBASE_CLIENT_EMAIL` | ใช่ | — | Service account `client_email` |
| `FIREBASE_PRIVATE_KEY` | ใช่ | — | Service account `private_key`; จะแปลง `\n` เป็นขึ้นบรรทัดใหม่ และลบเครื่องหมายคำพูดคู่รอบค่าหนึ่งคู่ |
| `WATERMUSIC_SECRET` | ใช่ | — | ความลับสำหรับเข้ารหัส PIN คำเชิญผู้ฟัง (สร้างด้วย `openssl rand -hex 32`) **ต้องคงค่าเดิมไว้:** ถ้าเปลี่ยน คำเชิญ QR เดิมจะใช้ไม่ได้ |
| `WATERMUSIC_YOUTUBE_API_KEY` | ไม่ | ว่าง | คีย์ YouTube Data API ฝั่งเซิร์ฟเวอร์สำหรับตรวจหลายคลิปพร้อมกัน หากไม่ตั้ง ระบบจะใช้ข้อมูลสาธารณะของวิดีโอ |
| `WATERMUSIC_PUBLIC_URL` | ไม่ | ว่าง (ใช้ origin ของคำขอ) | กำหนด origin สาธารณะสำหรับลิงก์เข้าห้องและ QR (เช่น `https://music.example.com`) หากตั้ง ต้องตรงกับ origin ของเบราว์เซอร์ เพราะคำขอ POST ถูกตรวจกับค่านี้ บน Vercel ปล่อยว่างเพื่อใช้ origin ของคำขอที่เข้ามา |

### ติดตั้งและเริ่มใช้งานในเครื่อง

```bash
git clone https://github.com/your-username/WaterMusic.git
cd WaterMusic
npm install
cp .env.example .env.local   # แล้วกรอกค่าตามตารางด้านบน
npm run dev                  # http://localhost:3000
```

ตรวจสอบ:

```bash
npm test          # ชุดทดสอบ Vitest
npm run build     # production build
```

### Deploy ขึ้น Vercel

1. นำ repository เข้า Vercel (หรือรัน `vercel`)
2. เพิ่มตัวแปรสภาพแวดล้อมที่จำเป็น 4 ตัว (`FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `WATERMUSIC_SECRET`) ในโปรเจกต์ และเพิ่ม `WATERMUSIC_YOUTUBE_API_KEY`, `WATERMUSIC_PUBLIC_URL` ตามต้องการ
3. Deploy ได้เลย Vercel จะเสิร์ฟหน้า App Router และ API route `/wm/*` (`maxDuration = 60`; `/wm/add` ดึงข้อมูล YouTube แบบ inline ภายในเวลานั้น)

ไม่มี background worker, ไม่มี SSE (`/wm/events` ตอบ 404), ไม่มี `rooms.json` และไม่มีการย้ายข้อมูลจากฐานข้อมูลเดิม ห้องที่หมดอายุและเอกสาร rate limit จะถูกล้างแบบ opportunistic (อย่างมากประมาณทุก 60 วินาที) ขณะรับคำขอ

### วิธีใช้งาน

#### 1. จอใหญ่ (Host)
1. เปิด `https://โดเมนของคุณ/host/<ชื่อห้อง>` บนทีวี/คอมพิวเตอร์ที่จะใช้เป็นจอบนใหญ่
2. ใส่ **ชื่อห้อง** (เช่น `ปาร์ตี้`) และ **รหัสผ่าน** (ใช้สำหรับยึดจอคืน หรือเข้าโหมดผู้ดูแล) → กด **เปิดห้อง**
3. ระบบแสดง **QR code, ลิงก์เข้าห้อง และรหัสผู้ฟัง 6 หลัก** บนจอ

#### 2. ผู้ฟัง (Guest, บนมือถือ)
1. สแกน QR จากจอใหญ่แล้วใส่ชื่อเล่น หรือพิมพ์ชื่อห้องที่หน้าแรกแล้วใส่ทั้งชื่อเล่นและรหัสผู้ฟัง
2. **วางลิงก์ YouTube** เพื่อเพิ่มเพลง หรือ **พิมพ์ชื่อเพลง** แล้วเลือกจากผลค้นหา
   คลิปที่ YouTube ยืนยันว่าจำกัดอายุจะไม่แสดงในผลค้นหาและเพิ่มเข้าคิวไม่ได้
3. ลบ/ข้ามได้เฉพาะเพลงของตัวเอง ทุกเพลงจะเล่นตามลำดับที่เพิ่มเข้ามา
4. ใช้ปุ่ม **⋮** ข้างชื่อห้องเพื่อเปลี่ยนภาษา เปลี่ยนชื่อเล่น หรือออกจากห้อง

#### 3. ผู้ดูแล (Admin / รีโมท)
1. ที่หน้าผู้ฟัง กดปุ่ม **ผู้ดูแล** แล้วใส่ **รหัสผ่านห้อง**
2. ใช้แถบควบคุมเพื่อ หยุด/เล่น, ข้าม, เริ่มใหม่, เพิ่ม/ลดเสียง, จัดลำดับ, ล้างคิว หรือปิดห้องทั้งหมด
3. กด **จำกัดเพลงต่อคน** บนแผงจอใหญ่หรือแผงผู้ดูแล เพื่อกำหนดจำนวนเพลงที่แต่ละคนรอในคิวได้
   ไม่นับเพลงที่กำลังเล่น ค่าเริ่มต้น `0` คือไม่จำกัดต่อคน โดยคิวรวมของห้องยังรับได้สูงสุด 300 เพลง

> ถ้าจอใหญ่หยุด poll เกิน 5 นาที ระบบจะปิดห้องให้เอง (ตรวจตอนล้างข้อมูลระหว่างรับคำขอ)

### API (คำนำหน้า `/wm`)

คำขอ POST ใช้ JSON จาก origin ของเว็บเดียวกัน (ไม่เกิน 16 KiB) และใช้คุกกี้ยืนยันสิทธิ์
คำสั่งที่ใช้ร่วมกันส่ง `role: "host"` หรือ `role: "admin"` ส่วนคำสั่ง Host ส่ง `hostSession`
ที่ได้จาก claim/check ด้วย เพื่อระบุรอบของจอใหญ่ ค่านี้ใช้ยืนยันสิทธิ์ด้วยตัวเองไม่ได้
หน้าเว็บ poll `GET /wm/room` แทนการสมัครรับ event และไม่มี `/wm/events` แล้ว

- `GET  /wm/health` — `{ok: true}`
- `GET  /wm/qr.svg?data=…` — สร้าง QR code (SVG)
- `GET  /wm/search?room=…&q=…` — ผลค้นหาเพลงจาก YouTube สำหรับผู้ฟังที่เข้าห้องแล้ว
- `GET  /wm/room?room=…&hostSession=…` — สถานะห้อง (ส่ง `hostSession` เฉพาะเมื่อ poll ในฐานะจอใหญ่; 401 = ต้องเข้าห้องก่อน หรือ `{error:"ไม่ใช่จอใหญ่ของห้องนี้"}` หาก `hostSession` ที่ส่งมาเก่าหรือไม่ถูกต้อง, 404 = ไม่พบ, 410 = ปิดแล้ว)
- `POST /wm/guest/join` `{room, nickname, pin | invite}` — เข้าห้องและรับคุกกี้ผู้ฟัง
- `POST /wm/guest/nickname` `{room, nickname}` / `POST /wm/guest/leave` `{room}` — จัดการเซสชันผู้ฟัง
- `POST /wm/add` `{room, role, url | videoId}` — เพิ่มเพลงเข้าคิว (ค่าเริ่มต้นของ role คือ `guest`)
- `POST /wm/remove` / `POST /wm/skip` — ลบ/ข้ามเพลง
- `POST /wm/host/claim` `{room, password, force}` — ยึดจอใหญ่ (สร้างห้องใหม่ถ้ายังไม่มี)
- `POST /wm/host/invite` `{room, hostSession}` — รับรหัสผู้ฟังและ QR สำหรับจอใหญ่ที่ยืนยันสิทธิ์แล้ว
- `POST /wm/host/song-limit` `{room, role, limit}` — ตั้งจำนวนเพลงที่รอได้ต่อผู้ฟัง (จอใหญ่หรือผู้ดูแล)
- `POST /wm/host/move|clear|pos|accepting|cmd` — จัดการคิว, เปิด/ปิดรับเพลง, ซิงก์สถานะ/คำสั่งควบคุม
- `GET  /wm/host/check?room=…` — ตรวจสอบคุกกี้จอใหญ่และรับ `hostSession` ปัจจุบัน
- `POST /wm/admin/login` `{room, password}` / `POST /wm/admin/logout` `{room}` — เปิดหรือยกเลิกเซสชันผู้ดูแล
- `POST /wm/admin/close` `{room, role}` — ปิดห้องในฐานะจอใหญ่หรือผู้ดูแล

### โครงสร้างโปรเจกต์

```
WaterMusic/
├── app/
│   └── wm/[...path]/route.ts   # route handler ของ /wm/* (Node runtime, maxDuration 60)
├── lib/
│   ├── api.ts                  # dispatch GET/POST + แปลง error
│   ├── auth.ts                 # รหัสผ่าน scrypt, โทเคน, คุกกี้, เข้ารหัสคำเชิญ
│   ├── cleanup.ts              # opportunistic sweep (จำกัดประมาณทุก 60 วินาที)
│   ├── config.ts               # อ่านตัวแปรสภาพแวดล้อมฝั่งเซิร์ฟเวอร์
│   ├── deps.ts                 # ประกอบ Firebase / YouTube / นาฬิกา
│   ├── firebase-store.ts       # Firestore สำหรับห้อง + rate limit พร้อม CAS transaction
│   ├── rooms.ts                # โมเดลห้องและ operation ทั้งหมด
│   ├── store.ts                # interface RoomStore + memory store สำหรับเทสต์
│   ├── youtube.ts              # ค้นหา/ข้อมูล/ตรวจอายุ YouTube
│   ├── qr.ts                   # QR SVG
│   └── types.ts, errors.ts, http.ts, util.ts
├── tests/                      # ชุดทดสอบ Vitest (memory store + YouTube จำลอง)
├── public/                     # หน้าเว็บ static เดิม (guest/host เปลี่ยนเป็น poll)
├── firestore.rules             # ปฏิเสธการเข้าถึงจากไคลเอนต์ (Admin SDK ข้ามกฎได้)
├── next.config.ts              # rewrite สำหรับ /, /r/:room, /host/:room + CSP/cache headers
├── .env.example
├── server.py                   # เซิร์ฟเวอร์ Python เดิม (สำหรับโฮสต์เอง)
├── requirements.txt            # dependencies ของเซิร์ฟเวอร์ Python เดิม
└── README.md, LICENSE
```

ไม่มีการย้ายข้อมูลจาก `rooms.json` ไป Firestore และ `server.py` เดิมยังใช้ `rooms.json` ที่เข้ารหัสไว้ใน `$XDG_STATE_HOME/watermusic/` ของตัวเอง

### หมายเหตุด้านความปลอดภัย
- รหัสผ่านห้องถูกเก็บเป็น **salted scrypt hash** (`N=16384, r=8, p=1`, คีย์ 64 ไบต์) — ไม่มีการเก็บรหัสผ่านเป็นตัวอักษรจริง
- คุกกี้จอใหญ่ ผู้ดูแล และผู้ฟังแยกกัน ใช้ **Secure / HttpOnly / SameSite=Strict** เซิร์ฟเวอร์เก็บโทเคนเป็น SHA-256 hash และกำหนดให้หมดอายุใน 14 วัน การออกจากระบบของผู้ฟังหรือผู้ดูแลและการยึดจอเพิกถอนสิทธิ์ที่เกี่ยวข้อง
- PIN คำเชิญผู้ฟังถูกเข้ารหัสด้วย **AES-256-GCM** โดยใช้ `WATERMUSIC_SECRET` คำเชิญใน QR/ลิงก์เป็นโทเคนที่แชร์ได้ ส่วนรหัส 6 หลักใช้สำหรับกรอกเอง
- กันเดาสุ่มรหัส: กรอกรหัสผิด 5 ครั้งภายใน 40 วินาที จะถูกหน่วงไว้ชั่วคราว (นับรวมทั้งระบบต่อห้อง ไม่แยกราย IP) และใช้ลิมิตเดียวกันกับ PIN ผู้ฟัง
- ข้อมูลลับ Firebase Admin, `WATERMUSIC_SECRET` และคีย์ YouTube API ใช้เฉพาะฝั่งเซิร์ฟเวอร์ กฎใน `firestore.rules` ปฏิเสธการอ่าน/เขียนจากไคลเอนต์โดยตรงทั้งหมด
- นโยบายความปลอดภัยของเบราว์เซอร์จำกัดสคริปต์ รูปภาพ และเฟรม ให้โหลดจากเว็บและแหล่ง YouTube ที่จำเป็น
- `public_state` ไม่เปิดเผยรหัสผ่าน แฮช โทเคนเซสชัน คำเชิญ หรือเวลา presence

### รายการตรวจหลัง deploy (Smoke checklist)
รายการเหล่านี้ตรวจครบไม่ได้หากไม่มีระบบจริง ควรลองครั้งหนึ่งหลัง deploy:
1. เปิด `/host/<ชื่อห้อง>` ด้วยชื่อห้องและรหัสผ่านใหม่ → ต้องเห็น QR และรหัส 6 หลัก
2. เปิดลิงก์เข้าห้องบนมือถือ สแกน QR (หรือกรอกรหัส) แล้วเข้าด้วยชื่อเล่น → ผู้ฟังต้องปรากฏบนจอใหญ่ภายในไม่กี่วินาที
3. เพิ่มลิงก์ YouTube จากหน้าผู้ฟัง → เพลงต้องเข้าคิวหรือเริ่มเล่นบนจอใหญ่
4. เปิด `/host/<ชื่อห้อง>` ในอีกเบราว์เซอร์ ยืนยันขั้นตอน "มีจอใหญ่อยู่แล้ว" แล้วยึดจอด้วย `force`
5. เข้าโหมดผู้ดูแลจากหน้าผู้ฟัง ลองหยุด/ข้าม/เปลี่ยนลิมิต/ปิดห้อง → ผู้ฟังต้องเห็นว่าห้องถูกปิด
6. ปล่อยจอใหญ่ไม่มีการ poll เกิน 5 นาที → ห้องต้องปิด (timeout) และถูกลบอีกประมาณ 5 นาที
7. ยืนยันว่า `/wm/events` ตอบ 404 และการเข้าถึง Firestore โดยตรงจากไคลเอนต์ถูกกฎที่เผยแพร่ปฏิเสธ

### สัญญาอนุญาต
เผยแพร่ภายใต้ [GNU General Public License v3.0](./LICENSE) (SPDX: `GPL-3.0-or-later`) — อ่านฉบับเต็มได้จากไฟล์ [`LICENSE`](./LICENSE) ใน repository นี้

### เซิร์ฟเวอร์ Python เดิม (โฮสต์เอง)

`server.py`, `requirements.txt` และตัวแปรสภาพแวดล้อมของ Python ด้านล่างยังคงอยู่ใน repository สำหรับโฮสต์เองโดยไม่ใช้ Vercel/Firebase และไม่มีผลกับแอป Next.js

| ตัวแปร | ค่าเริ่มต้น | ความหมาย |
| --- | --- | --- |
| `WATERMUSIC_HOST` | `127.0.0.1` | แอดเดรสที่ bind |
| `WATERMUSIC_PORT` | `8080` | พอร์ต |
| `WATERMUSIC_PUBLIC_URL` | `http://localhost:<พอร์ต>` | HTTPS origin ที่เบราว์เซอร์ใช้จริง |
| `WATERMUSIC_BASE` | ว่าง | คำนำหน้าพาธสำหรับลิงก์เข้าห้อง |
| `WATERMUSIC_YOUTUBE_API_KEY` | ไม่ได้ตั้ง | คีย์ YouTube Data API ฝั่งเซิร์ฟเวอร์ |

รัน `pip install -r requirements.txt` แล้ว `WATERMUSIC_PUBLIC_URL=https://music.example.com python3 server.py` หลัง HTTPS reverse proxy (เช่น Caddy) เซิร์ฟเวอร์เดิมเก็บ `rooms.json` ที่เข้ารหัสและกุญแจไว้ใน `$XDG_STATE_HOME/watermusic/` และ `_room_state` ถูกแก้ให้การ poll จาก `host.js` ใหม่รีเฟรช `host_seen` หน้าผู้ฟัง/จอใหญ่ที่ poll จึงใช้กับเซิร์ฟเวอร์เดิมได้
