import { randomBytes, randomInt } from "node:crypto";
import {
  ADMIN_COOKIE,
  COOKIE_MAX_AGE,
  GUEST_COOKIE,
  HOST_COOKIE,
  LEGACY_GUEST_COOKIE,
  MAX_RATE_HITS,
  RATE_WINDOW,
  authCookie,
  cookieName,
  decryptInvite,
  encryptInvite,
  hashPassword,
  hashToken,
  parseCookie,
  timingSafeEqualStr,
  verifyPassword,
} from "./auth";
import { BadRequestError, BusyError, GuestJoinRequiredError, RoomClosedError, RoomNotFoundError, StaffRequiredError } from "./errors";
import { qrSvg } from "./qr";
import type { RoomStore, RoomRow } from "./store";
import { NAME_BAD_RE, type ApiResult, type GuestSession, type PasswordHash, type PublicItem, type PublicState, type QueueItem, type Room, type VideoInfo, type Youtube } from "./types";
import { cleanStr, numDur, youtubeThumbnail } from "./util";

export const GUEST_STALE = 75;
export const HOST_TIMEOUT = 300;
export const ROOM_TTL_AFTER_CLOSE = 300;
export const MAX_QUEUE = 300;
export const PRESENCE_FRESH_SEC = 10;
export const MAX_CAS_RETRIES = 12;

export interface Deps {
  store: RoomStore;
  youtube: Youtube;
  secret: string;
  now: () => number;
}

export function roomKey(name: unknown): string {
  return typeof name === "string" ? name.trim().slice(0, 40) : "";
}

export function validName(name: string): boolean {
  const n = (name || "").trim();
  if (n.length < 1 || n.length > 40) return false;
  if (NAME_BAD_RE.test(n)) return false;
  for (const ch of n) {
    const code = ch.codePointAt(0)!;
    if (code < 32 || code === 127 || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  if (n.replace(/\./g, "") === "") return false;
  return true;
}

export function newRoom(key: string, password: PasswordHash, now: number): Room {
  return {
    key,
    password,
    host_token_hash: "",
    host_session: "",
    host_expires_at: 0,
    host_seen: now,
    queue: [],
    now: null,
    playing: false,
    pos: 0,
    at: now,
    dur: 0,
    admins: {},
    guest_invite: "",
    guest_sessions: {},
    seen: {},
    seq: 0,
    cmd_seq: 0,
    cmd: null,
    play_guard_until: 0,
    playback_revision: 0,
    last_skip: null,
    accepting: true,
    song_limit: 0,
    fullscreen: false,
    created_at: now,
    closed: null,
    closed_at: null,
  };
}

export function touchGuest(room: Room, clientId: string, now: number): void {
  if (clientId) room.seen[clientId] = now;
}

export function pruneRoom(room: Room, now: number): boolean {
  let changed = false;
  for (const [k, ts] of Object.entries(room.admins)) {
    if (now - ts >= COOKIE_MAX_AGE) {
      delete room.admins[k];
      changed = true;
    }
  }
  for (const [k, g] of Object.entries(room.guest_sessions)) {
    if (now >= g.expires_at) {
      delete room.guest_sessions[k];
      changed = true;
    }
  }
  for (const [k, ts] of Object.entries(room.seen)) {
    if (now - ts >= GUEST_STALE) {
      delete room.seen[k];
      changed = true;
    }
  }
  return changed;
}

function bump(room: Room): void {
  room.seq += 1;
}

function randomToken(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

export function guestsOnline(room: Room, now: number): number {
  return Object.values(room.seen).filter((ts) => now - ts < GUEST_STALE).length;
}

export function hostSessionValid(room: Room, now: number): boolean {
  return Boolean(room.host_token_hash) && now < room.host_expires_at;
}

export function hostActive(room: Room, now: number): boolean {
  return hostSessionValid(room, now) && now - room.host_seen < 45;
}

export function effectivePlaying(room: Room, now: number): boolean {
  if (!room.playing || !room.now) return false;
  if (!hostActive(room, now)) return false;
  return now - Number(room.at || 0) < 14;
}

export function decorated(item: QueueItem, viewer: string): PublicItem {
  return {
    id: item.id,
    videoId: item.videoId,
    title: item.title,
    author: item.author,
    thumb: item.thumb,
    art: item.art || item.thumb,
    duration: item.duration,
    nickname: item.nickname ?? "",
    mine: Boolean(viewer) && item.by === viewer,
  };
}

export function queuedBy(room: Room, viewer: string): number {
  return room.queue.filter((item) => item.by === viewer).length;
}

export function publicState(room: Room, guest: GuestSession | null, now: number): PublicState {
  const viewer = guest ? guest.id : "";
  return {
    room: room.key,
    closed: room.closed,
    guests: guestsOnline(room, now),
    hostActive: hostActive(room, now),
    nickname: guest ? guest.nickname : "",
    now: room.now ? decorated(room.now, viewer) : null,
    queue: room.queue.map((item) => decorated(item, viewer)),
    mine: queuedBy(room, viewer),
    playback: {
      playing: effectivePlaying(room, now),
      requestedPlaying: room.playing,
      revision: room.playback_revision,
      pos: room.pos,
      at: room.at,
      dur: room.dur || room.now?.duration || 0,
    },
    cmd: { action: room.cmd, seq: room.cmd_seq },
    lastSkip: room.last_skip ?? null,
    accepting: room.accepting,
    songLimit: room.song_limit,
    fullscreen: Boolean(room.fullscreen),
    seq: room.seq,
  };
}

export function advance(room: Room, now: number): void {
  room.play_guard_until = now + 8;
  if (room.queue.length) {
    room.now = room.queue.shift()!;
    room.playing = true;
    room.dur = room.now.duration || 0;
  } else {
    room.now = null;
    room.playing = false;
    room.dur = 0;
  }
  room.pos = 0;
  room.at = now;
}

export function closeRoom(room: Room, reason: string, now: number): string {
  if (room.closed) return room.closed;
  room.closed = reason;
  room.closed_at = now;
  room.playing = false;
  room.now = null;
  room.queue = [];
  room.guest_invite = "";
  room.guest_sessions = {};
  room.host_token_hash = "";
  room.host_session = "";
  room.host_expires_at = 0;
  room.admins = {};
  room.seen = {};
  room.seq += 1;
  return reason;
}

export function makeItem(info: VideoInfo, guest: GuestSession | null, now: number): QueueItem {
  const vid = info.videoId;
  const thumb = youtubeThumbnail(info.thumb, vid);
  return {
    id: randomBytes(6).toString("base64url"),
    videoId: vid,
    title: info.title,
    author: info.author ?? "",
    thumb,
    art: youtubeThumbnail(info.art || thumb, vid),
    duration: info.duration ?? null,
    by: guest ? guest.id : "",
    nickname: guest ? guest.nickname : "",
    at: now,
  };
}

export function guestNickname(body: Record<string, unknown>): string {
  const raw = body.nickname;
  const nickname = typeof raw === "string" ? cleanStr(raw, 25) : "";
  const len = Array.from(nickname).length;
  if (len < 1 || len > 24) throw new BadRequestError("ใส่ชื่อเล่น 1–24 ตัวอักษร");
  return nickname;
}

// ---- cookie / role glue --------------------------------------------------- //

export function cookieKey(room: Room, prefix: string, cookieHeader: string | null): string {
  const token = parseCookie(cookieHeader, cookieName(room.key, prefix));
  return token ? hashToken(token) : "";
}

export function isHost(room: Room, cookieHeader: string | null, session: string | null, now: number): boolean {
  return (
    hostSessionValid(room, now) &&
    (session === null || session === room.host_session) &&
    timingSafeEqualStr(cookieKey(room, HOST_COOKIE, cookieHeader), room.host_token_hash)
  );
}

export function isAdmin(room: Room, cookieHeader: string | null, now: number): boolean {
  const key = cookieKey(room, ADMIN_COOKIE, cookieHeader);
  const issued = room.admins[key];
  return issued !== undefined && now - issued < COOKIE_MAX_AGE;
}

export function guestKey(room: Room, cookieHeader: string | null): string {
  const key = cookieKey(room, GUEST_COOKIE, cookieHeader);
  if (key) return key;
  const legacy = cookieKey(room, LEGACY_GUEST_COOKIE, cookieHeader);
  const guest = room.guest_sessions[legacy];
  return guest && guest.legacy_cookie ? legacy : "";
}

export function guestSession(room: Room, key: string, now: number): GuestSession | null {
  const guest = room.guest_sessions[key];
  return guest && now < guest.expires_at ? guest : null;
}

export function currentGuest(room: Room, cookieHeader: string | null, now: number): GuestSession | null {
  return guestSession(room, guestKey(room, cookieHeader), now);
}

export function requireStaff(room: Room, cookieHeader: string | null, body: Record<string, unknown>, now: number): void {
  const b = body ?? {};
  const role = b.role;
  if (role === "host" && isHost(room, cookieHeader, typeof b.hostSession === "string" ? b.hostSession : "", now)) return;
  if (role === "admin" && isAdmin(room, cookieHeader, now)) return;
  throw new StaffRequiredError();
}

export function participant(
  room: Room,
  cookieHeader: string | null,
  body: Record<string, unknown>,
  now: number,
): { guest: GuestSession | null; staff: boolean } {
  if (room.closed) throw new RoomClosedError(room.closed);
  const guest = currentGuest(room, cookieHeader, now);
  const b = body ?? {};
  if ((b.role === undefined ? "guest" : b.role) !== "guest") {
    requireStaff(room, cookieHeader, b, now);
    return { guest, staff: true };
  }
  if (!guest) throw new GuestJoinRequiredError();
  return { guest, staff: false };
}

// ---- CAS transactions ------------------------------------------------------ //

export type TxOutcome<R> = { write: true; room: Room; result: R } | { write: false; result: R };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function transactRoom<R>(
  deps: Pick<Deps, "store" | "now">,
  key: string,
  fn: (row: RoomRow | null) => TxOutcome<R> | Promise<TxOutcome<R>>,
  maxRetries = MAX_CAS_RETRIES,
): Promise<R> {
  for (let attempt = 0; ; attempt++) {
    const row = await deps.store.getRoom(key);
    const outcome = await fn(row);
    if (!outcome.write) return outcome.result;
    const ok = row
      ? await deps.store.updateRoom(key, row.version, outcome.room)
      : await deps.store.insertRoom(key, outcome.room);
    if (ok) return outcome.result;
    if (attempt >= maxRetries) throw new BusyError();
    await sleep(5 + Math.random() * 20);
  }
}

// ---- request operations ---------------------------------------------------- //

export interface ReqCtx {
  deps: Deps;
  cookieHeader: string | null;
  originHeader: string | null;
  publicUrl: string;
}

const CLAIM_NAME_ERROR =
  "ชื่อห้องใช้ได้ 1-40 ตัวอักษร ห้ามมีอักขระพัง URL เช่น / ? # % & = + : ; \" < > | และห้ามเป็นจุดล้วน";

async function rateLimited(deps: Deps, tag: string, now: number): Promise<boolean> {
  return (await deps.store.countRateHits(tag, now - RATE_WINDOW)) >= MAX_RATE_HITS;
}

export async function getRoomState(req: ReqCtx, key: string, hostSession: string | null): Promise<ApiResult> {
  return transactRoom(req.deps, key, (row) => {
    const now = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);

    const hostValid = hostSession !== null && isHost(room, req.cookieHeader, hostSession, now);
    if (hostSession !== null && !hostValid) {
      return { write: false, result: { status: 401, body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" } } };
    }
    const guest = currentGuest(room, req.cookieHeader, now);
    const admin = isAdmin(room, req.cookieHeader, now);
    if (!guest && !(admin || isHost(room, req.cookieHeader, null, now))) throw new GuestJoinRequiredError();

    let dirty = pruneRoom(room, now);
    if (hostValid && now - room.host_seen > PRESENCE_FRESH_SEC) {
      room.host_seen = now;
      dirty = true;
    }
    let cookies: string[] | undefined;
    if (guest) {
      if (room.seen[guest.id] === undefined || now - room.seen[guest.id] > PRESENCE_FRESH_SEC) {
        touchGuest(room, guest.id, now);
        dirty = true;
      }
      if (guest.legacy_cookie) {
        const guestCookieName = cookieName(room.key, GUEST_COOKIE);
        if (parseCookie(req.cookieHeader, guestCookieName)) {
          // Confirm delivery before disabling the old cookie, so a retry keeps ownership.
          delete guest.legacy_cookie;
          dirty = true;
        } else {
          const raw = parseCookie(req.cookieHeader, cookieName(room.key, LEGACY_GUEST_COOKIE));
          const lifetime = Math.max(1, Math.ceil(guest.expires_at - now));
          cookies = [
            authCookie(guestCookieName, raw, lifetime),
            authCookie(cookieName(room.key, LEGACY_GUEST_COOKIE), "", 0),
          ];
        }
      }
    }
    const state = { ...publicState(room, guest, now), admin };
    const result: ApiResult = { status: 200, body: state };
    if (cookies) result.cookies = cookies;
    return dirty ? { write: true, room, result } : { write: false, result };
  });
}

export async function searchSongs(req: ReqCtx, key: string, q: string): Promise<ApiResult> {
  const row = await req.deps.store.getRoom(key);
  if (!row) throw new RoomNotFoundError();
  const room = row.data;
  if (room.closed) throw new RoomClosedError(room.closed);
  participant(room, req.cookieHeader, {}, req.deps.now());

  const term = q.trim().slice(0, 200);
  const results = term ? await req.deps.youtube.search(term) : [];
  const ratings = await req.deps.youtube.videoAgeRatings(
    results.map((item) => item.videoId),
    { watchWait: 1.2, reservedSlots: 2 },
  );
  const visible = results.filter((item) => ratings[item.videoId] !== true);
  for (const item of visible) req.deps.youtube.storeMeta(item.videoId, item);
  return { status: 200, body: { results: visible } };
}

export async function claimHost(req: ReqCtx, body: Record<string, unknown>): Promise<ApiResult> {
  const key = roomKey(body.room);
  const password = body.password;
  if (!validName(key)) throw new BadRequestError(CLAIM_NAME_ERROR);
  if (typeof password !== "string" || !password) throw new BadRequestError("ต้องตั้งรหัสผ่าน");

  const rateTag = `pw|${key}`;
  const raw = randomToken(32);
  const session = randomToken(12);
  const assign = (room: Room, at: number): void => {
    room.admins = {};
    room.host_token_hash = hashToken(raw);
    room.host_session = session;
    room.host_seen = at;
    room.host_expires_at = at + COOKIE_MAX_AGE;
    bump(room);
  };

  const result = await transactRoom<ApiResult>(req.deps, key, async (row) => {
    const at = req.deps.now();
    const joinUrl = `${req.publicUrl}/r/${encodeURIComponent(key)}`;
    if (!row || row.data.closed) {
      const candidate = newRoom(key, hashPassword(password), at);
      assign(candidate, at);
      return {
        write: true,
        room: candidate,
        result: {
          status: 200,
          body: { room: key, cmdSeq: candidate.cmd_seq, hostSession: session, created: true, joinUrl },
        },
      };
    }
    const room = row.data;
    if (await rateLimited(req.deps, rateTag, at)) {
      return { write: false, result: { status: 429, body: { error: "ลองอีกครั้งในอีกสักครู่" } } };
    }
    if (!verifyPassword(password, room.password)) {
      if (!(await req.deps.store.recordRateHit(rateTag, at, at - RATE_WINDOW, MAX_RATE_HITS))) {
        return { write: false, result: { status: 429, body: { error: "ลองอีกครั้งในอีกสักครู่" } } };
      }
      return { write: false, result: { status: 403, body: { error: "รหัสห้องไม่ถูกต้อง" } } };
    }
    if (hostActive(room, at) && body.force !== true) {
      return { write: false, result: { status: 409, body: { error: "ห้องนี้มีจอใหญ่อยู่แล้ว" } } };
    }
    assign(room, at);
    return {
      write: true,
      room,
      result: {
        status: 200,
        body: { room: key, cmdSeq: room.cmd_seq, hostSession: session, created: false, joinUrl },
      },
    };
  });
  if (result.status !== 200) return result;
  return { ...result, cookies: [authCookie(cookieName(key, HOST_COOKIE), raw)] };
}

export async function adminLogin(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  const raw = randomToken(32);
  const password = body.password;
  return transactRoom<ApiResult>(req.deps, key, async (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    const rateTag = `pw|${room.key}`;
    if (await rateLimited(req.deps, rateTag, at)) {
      return { write: false, result: { status: 429, body: { error: "ลองอีกครั้งในอีกสักครู่" } } };
    }
    if (typeof password !== "string" || !verifyPassword(password, room.password)) {
      if (!(await req.deps.store.recordRateHit(rateTag, at, at - RATE_WINDOW, MAX_RATE_HITS))) {
        return { write: false, result: { status: 429, body: { error: "ลองอีกครั้งในอีกสักครู่" } } };
      }
      return { write: false, result: { status: 403, body: { error: "รหัสห้องไม่ถูกต้อง" } } };
    }
    delete room.admins[cookieKey(room, ADMIN_COOKIE, req.cookieHeader)];
    room.admins[hashToken(raw)] = at;
    bump(room);
    return {
      write: true,
      room,
      result: {
        status: 200,
        body: { ok: true },
        cookies: [authCookie(cookieName(room.key, ADMIN_COOKIE), raw)],
      },
    };
  });
}

export async function adminLogout(req: ReqCtx, key: string): Promise<ApiResult> {
  if (!validName(key)) throw new RoomNotFoundError();
  await transactRoom(req.deps, key, (row) => {
    if (!row) return { write: false, result: null };
    const room = row.data;
    const adminKey = cookieKey(room, ADMIN_COOKIE, req.cookieHeader);
    const revoked = adminKey in room.admins;
    if (revoked) {
      delete room.admins[adminKey];
      bump(room);
    }
    return { write: revoked, room, result: null };
  });
  return { status: 200, body: "ok", cookies: [authCookie(cookieName(key, ADMIN_COOKIE), "", 0)] };
}

export async function adminCheck(req: ReqCtx, key: string): Promise<ApiResult> {
  const row = await req.deps.store.getRoom(key);
  if (!row) return { status: 401, body: { error: "โทเคนผู้ดูแลไม่ถูกต้อง" } };
  const room = row.data;
  if (room.closed) throw new RoomClosedError(room.closed);
  if (isAdmin(room, req.cookieHeader, req.deps.now())) return { status: 200, body: { ok: true } };
  return { status: 401, body: { error: "โทเคนผู้ดูแลไม่ถูกต้อง" } };
}

export async function joinGuest(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, async (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);

    const existing = currentGuest(room, req.cookieHeader, at);
    if (existing) return { write: false, result: { status: 200, body: { nickname: existing.nickname } } };

    const nickname = guestNickname(body);
    const storedInvite = room.guest_invite;
    const pin = decryptInvite(storedInvite, req.deps.secret);
    const invite = body.invite ?? "";
    if (invite) {
      if (
        !pin ||
        typeof invite !== "string" ||
        !/^[\x00-\x7f]*$/.test(invite) ||
        !timingSafeEqualStr(invite, storedInvite)
      ) {
        return {
          write: false,
          result: { status: 403, body: { error: "คำเชิญไม่ถูกต้องหรือหมดอายุแล้ว", code: "invalid_invite" } },
        };
      }
    } else {
      const rateTag = `join|${hashToken(storedInvite || room.key)}`;
      if (await rateLimited(req.deps, rateTag, at)) {
        return { write: false, result: { status: 429, body: { error: "ลองอีกครั้งในอีกสักครู่" } } };
      }
      const enteredPin = body.pin ?? "";
      if (
        !pin ||
        typeof enteredPin !== "string" ||
        !/^[0-9]{6}$/.test(enteredPin) ||
        !timingSafeEqualStr(enteredPin, pin)
      ) {
        if (!(await req.deps.store.recordRateHit(rateTag, at, at - RATE_WINDOW, MAX_RATE_HITS))) {
          return { write: false, result: { status: 429, body: { error: "ลองอีกครั้งในอีกสักครู่" } } };
        }
        return { write: false, result: { status: 403, body: { error: "รหัสเข้าห้องไม่ถูกต้อง" } } };
      }
    }

    const raw = randomToken(32);
    const guest: GuestSession = { id: randomToken(12), nickname, expires_at: at + COOKIE_MAX_AGE };
    room.guest_sessions[hashToken(raw)] = guest;
    touchGuest(room, guest.id, at);
    bump(room);
    return {
      write: true,
      room,
      result: {
        status: 200,
        body: { nickname },
        cookies: [authCookie(cookieName(room.key, GUEST_COOKIE), raw)],
      },
    };
  });
}

export async function renameGuest(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    const guest = currentGuest(room, req.cookieHeader, at);
    if (!guest) throw new GuestJoinRequiredError();
    const nickname = guestNickname(body);
    guest.nickname = nickname;
    for (const item of room.queue) {
      if (item.by === guest.id) item.nickname = nickname;
    }
    if (room.now && room.now.by === guest.id) room.now.nickname = nickname;
    bump(room);
    return { write: true, room, result: { status: 200, body: { nickname } } };
  });
}

export async function leaveGuest(req: ReqCtx, key: string): Promise<ApiResult> {
  if (!validName(key)) throw new RoomNotFoundError();
  await transactRoom(req.deps, key, (row) => {
    if (!row) return { write: false, result: null };
    const room = row.data;
    const keyOfGuest = guestKey(room, req.cookieHeader);
    const guest = keyOfGuest ? room.guest_sessions[keyOfGuest] : undefined;
    const adminKey = cookieKey(room, ADMIN_COOKIE, req.cookieHeader);
    const adminRevoked = adminKey in room.admins;
    if (adminRevoked) delete room.admins[adminKey];
    if (guest) {
      delete room.guest_sessions[keyOfGuest];
      delete room.seen[guest.id];
    }
    const changed = Boolean(guest) || adminRevoked;
    if (changed) bump(room);
    return { write: changed, room, result: null };
  });
  return {
    status: 200,
    body: "ok",
    cookies: [GUEST_COOKIE, LEGACY_GUEST_COOKIE, ADMIN_COOKIE].map((prefix) =>
      authCookie(cookieName(key, prefix), "", 0),
    ),
  };
}

export async function hostCheck(req: ReqCtx, key: string, hostSession: string | null): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    if (!isHost(room, req.cookieHeader, hostSession, at)) {
      return { write: false, result: { status: 401, body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" } } };
    }
    room.host_seen = at;
    return {
      write: true,
      room,
      result: {
        status: 200,
        body: { ok: true, cmdSeq: room.cmd_seq, hostSession: room.host_session },
      },
    };
  });
}

export async function hostInvite(req: ReqCtx, key: string, hostSession: string | null): Promise<ApiResult> {
  const issued = await transactRoom<{ status: number; body: unknown; pin?: string; invite?: string }>(
    req.deps,
    key,
    (row) => {
      const at = req.deps.now();
      if (!row) throw new RoomNotFoundError();
      const room = row.data;
      if (room.closed) throw new RoomClosedError(room.closed);
      const session = typeof hostSession === "string" ? hostSession : "";
      if (!isHost(room, req.cookieHeader, session, at)) {
        return { write: false, result: { status: 401, body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" } } };
      }
      const existing = decryptInvite(room.guest_invite, req.deps.secret);
      if (existing) {
        return { write: false, result: { status: 200, body: null, pin: existing, invite: room.guest_invite } };
      }
      const pin = randomInt(0, 1_000_000).toString().padStart(6, "0");
      const invite = encryptInvite(pin, req.deps.secret);
      room.guest_invite = invite;
      return { write: true, room, result: { status: 200, body: null, pin, invite } };
    },
  );
  if (issued.status !== 200) return { status: issued.status, body: issued.body };
  const base = req.originHeader || req.publicUrl;
  const url = `${base}/r/${encodeURIComponent(key)}#invite=${issued.invite}`;
  const svg = await qrSvg(url);
  return {
    status: 200,
    body: { pin: issued.pin, qr: Buffer.from(svg, "utf8").toString("base64") },
  };
}

// ---- queue, playback and staff operations ---------------------------------- //

export async function addSong(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  const initialRow = await req.deps.store.getRoom(key);
  if (!initialRow) throw new RoomNotFoundError();
  const initialRoom = initialRow.data;
  if (initialRoom.closed) throw new RoomClosedError(initialRoom.closed);
  const initial = participant(initialRoom, req.cookieHeader, body, req.deps.now());
  if (!initialRoom.accepting && !initial.staff) {
    return { status: 403, body: { error: "ห้องปิดรับเพลงชั่วคราว" } };
  }

  let vid: string;
  if (body.url) {
    vid = typeof body.url === "string" ? (req.deps.youtube.extractVideoId(body.url) ?? "") : "";
    if (!vid) return { status: 400, body: { error: "ไม่รู้จักลิงก์ YouTube นี้" } };
  } else if (req.deps.youtube.isValidVideoId(body.videoId)) {
    vid = body.videoId;
  } else {
    return { status: 400, body: { error: "ไม่มีเพลงให้เพิ่ม" } };
  }

  const ratings = await req.deps.youtube.videoAgeRatings([vid], { watchWait: 2 });
  if (ratings[vid] === true) {
    return {
      status: 422,
      body: { error: "ไม่สามารถเพิ่มวิดีโอนี้ได้ เนื่องจากถูกจำกัดอายุ", code: "age_restricted" },
    };
  }

  const cached = req.deps.youtube.cachedMeta(vid);
  let info: VideoInfo;
  if (cached) {
    info = cached;
  } else {
    const bodyInfo: VideoInfo = {
      videoId: vid,
      title: cleanStr(body.title, 200) || `YouTube video ${vid}`,
      author: cleanStr(body.author, 100),
      duration: numDur(body.duration),
      thumb: typeof body.thumb === "string" ? body.thumb : "",
      art: "",
    };
    try {
      const linked = await req.deps.youtube.linkItem(vid);
      const linkedTitle = cleanStr(linked.title, 200);
      info = {
        videoId: vid,
        title: linkedTitle && linkedTitle !== `YouTube video ${vid}` ? linkedTitle : bodyInfo.title,
        author: cleanStr(linked.author, 100) || bodyInfo.author,
        duration: linked.duration ?? bodyInfo.duration,
        thumb: linked.thumb || bodyInfo.thumb,
        art: linked.art || "",
      };
    } catch {
      info = bodyInfo;
    }
  }

  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    const { guest, staff } = participant(room, req.cookieHeader, body, at);
    if (!room.accepting && !staff) {
      return { write: false, result: { status: 403, body: { error: "ห้องปิดรับเพลงชั่วคราว" } } };
    }
    if (room.queue.length >= MAX_QUEUE) {
      return { write: false, result: { status: 413, body: { error: "คิวเต็มแล้ว" } } };
    }
    const viewer = guest ? guest.id : "";
    const limit = room.song_limit;
    if (!staff && limit && queuedBy(room, viewer) >= limit) {
      return { write: false, result: { status: 409, body: { error: "คุณมีเพลงรอในคิวถึงลิมิตแล้ว" } } };
    }
    touchGuest(room, viewer, at);
    const item = makeItem(info, guest, at);
    let pos = 0;
    if (room.now === null && hostActive(room, at) && room.queue.length === 0) {
      room.now = item;
      room.playing = true;
      room.pos = 0;
      room.at = at;
      room.dur = item.duration || 0;
    } else {
      room.queue.push(item);
      pos = room.queue.length;
    }
    const stateItem = decorated(item, viewer);
    bump(room);
    return { write: true, room, result: { status: 200, body: { item: stateItem, pos } } };
  });
}

export async function removeSong(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    const { guest, staff } = participant(room, req.cookieHeader, body, at);
    const itemId = typeof body.id === "string" ? body.id : "";
    const idx = room.queue.findIndex((item) => item.id === itemId);
    if (idx < 0) return { write: false, result: { status: 404, body: { error: "ไม่พบเพลงนี้ในคิว" } } };
    const item = room.queue[idx];
    if (!staff && guest!.id !== item.by) {
      return { write: false, result: { status: 403, body: { error: "ลบได้เฉพาะเพลงของตัวเองเท่านั้น" } } };
    }
    room.queue.splice(idx, 1);
    bump(room);
    const state = { ...publicState(room, guest, at), admin: isAdmin(room, req.cookieHeader, at) };
    return { write: true, room, result: { status: 200, body: state } };
  });
}

export async function skipSong(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    const { guest, staff } = participant(room, req.cookieHeader, body, at);
    const current = room.now;
    if (!current) return { write: false, result: { status: 400, body: { error: "ยังไม่มีเพลงกำลังเล่นอยู่" } } };
    if (body.id && body.id !== current.id) {
      return { write: false, result: { status: 409, body: { error: "เพลงนั้นไม่ได้กำลังเล่น" } } };
    }
    if (!staff && guest!.id !== current.by) {
      return {
        write: false,
        result: { status: 403, body: { error: "ข้ามได้เฉพาะเจ้าของเพลง จอใหญ่ หรือผู้ดูแลเท่านั้น" } },
      };
    }
    advance(room, at);
    bump(room);
    const state = { ...publicState(room, guest, at), admin: isAdmin(room, req.cookieHeader, at) };
    return { write: true, room, result: { status: 200, body: state } };
  });
}

export async function moveSong(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    requireStaff(room, req.cookieHeader, body, at);
    const queue = room.queue;
    const idx = queue.findIndex((item) => item.id === body.id);
    if (idx < 0) return { write: false, result: { status: 404, body: { error: "ไม่พบเพลงนี้ในคิว" } } };
    let to = body.to === "up" ? idx - 1 : idx + 1;
    to = Math.max(0, Math.min(queue.length - 1, to));
    const [item] = queue.splice(idx, 1);
    queue.splice(to, 0, item);
    bump(room);
    return { write: true, room, result: { status: 200, body: "ok" } };
  });
}

export async function clearQueue(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    requireStaff(room, req.cookieHeader, body, at);
    room.queue = [];
    bump(room);
    return { write: true, room, result: { status: 200, body: "ok" } };
  });
}

export async function setAccepting(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    requireStaff(room, req.cookieHeader, body, at);
    room.accepting = "on" in body ? Boolean(body.on) : true;
    bump(room);
    return { write: true, room, result: { status: 200, body: "ok" } };
  });
}

export async function setSongLimit(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    requireStaff(room, req.cookieHeader, body, at);
    const limit = body.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0 || limit >= 2 ** 53) {
      throw new BadRequestError("ใส่จำนวนเต็มตั้งแต่ 0 ขึ้นไป");
    }
    if (limit !== room.song_limit) {
      room.song_limit = limit;
      bump(room);
      return { write: true, room, result: { status: 200, body: { songLimit: limit, seq: room.seq } } };
    }
    return { write: false, result: { status: 200, body: { songLimit: limit, seq: room.seq } } };
  });
}

const CMD_ACTIONS = new Set(["toggle", "restart", "volup", "voldown", "fullscreen"]);

export async function sendCmd(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    requireStaff(room, req.cookieHeader, body, at);
    const action = body.action;
    if (typeof action !== "string" || !CMD_ACTIONS.has(action)) {
      return { write: false, result: { status: 400, body: { error: "ไม่รู้จักคำสั่งนี้" } } };
    }
    room.cmd = action;
    room.cmd_seq += 1;
    bump(room);
    return { write: true, room, result: { status: 200, body: "ok" } };
  });
}

function toFloat(value: unknown): number {
  if (typeof value === "number") return value;
  if (value === undefined || value === null || value === "" || value === false || value === 0) return 0;
  if (typeof value === "string") return value.trim() ? Number(value) : NaN;
  if (typeof value === "boolean") return value ? 1 : 0;
  return NaN;
}

function updatePlaybackState(room: Room, body: Record<string, unknown>, at: number): void {
  const nowId = room.now ? room.now.id : null;
  const sequenced = "revision" in body;
  const control = sequenced && "playing" in body;
  const revision = body.revision;
  if (sequenced) {
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0 || !body.id) {
      throw new BadRequestError("ข้อมูลการเล่นไม่ถูกต้อง");
    }
    if (body.id !== nowId) return;
    const currentRevision = room.playback_revision;
    if (control && revision <= currentRevision) return;
    if (!control && revision !== currentRevision) return;
  }

  const position = toFloat(body.pos);
  const duration = toFloat(body.dur);
  if (!Number.isFinite(position) || !Number.isFinite(duration) || duration < 0) {
    throw new BadRequestError("ข้อมูลการเล่นไม่ถูกต้อง");
  }

  const snapshot = JSON.stringify([room.playing, room.fullscreen, room.dur, room.last_skip, nowId]);
  let seekJump = false;
  if ("pos" in body) {
    const incoming = Math.max(0, position);
    const expected = Number(room.pos || 0) + (room.playing ? at - Number(room.at || 0) : 0);
    seekJump = Math.abs(incoming - expected) > 2.5;
    room.pos = incoming;
    room.at = at;
  }
  if (duration) room.dur = duration;
  if ("fullscreen" in body) room.fullscreen = Boolean(body.fullscreen);
  if ("playing" in body) {
    const playing = Boolean(body.playing);
    // Older Host clients report transient pauses while the next video loads.
    const guard =
      !control && !playing && at < Number(room.play_guard_until || 0) && position < 3;
    if (!guard) room.playing = playing;
    if (control) room.playback_revision = revision as number;
  }
  if (body.error && room.now) room.last_skip = { at };
  if (body.ended && room.now) advance(room, at);

  const current = JSON.stringify([
    room.playing,
    room.fullscreen,
    room.dur,
    room.last_skip,
    room.now ? room.now.id : null,
  ]);
  if (control || seekJump || current !== snapshot) bump(room);
}

export async function updatePlayback(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) return { write: false, result: { status: 401, body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" } } };
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    const session = typeof body.hostSession === "string" ? body.hostSession : "";
    if (!isHost(room, req.cookieHeader, session, at)) {
      return { write: false, result: { status: 401, body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" } } };
    }
    room.host_seen = at;
    updatePlaybackState(room, body, at);
    return { write: true, room, result: { status: 200, body: "ok" } };
  });
}

export async function closeRoomAsStaff(req: ReqCtx, key: string, body: Record<string, unknown>): Promise<ApiResult> {
  return transactRoom<ApiResult>(req.deps, key, (row) => {
    const at = req.deps.now();
    if (!row) throw new RoomNotFoundError();
    const room = row.data;
    if (room.closed) throw new RoomClosedError(room.closed);
    requireStaff(room, req.cookieHeader, body, at);
    closeRoom(room, "admin", at);
    return { write: true, room, result: { status: 200, body: "ok" } };
  });
}
