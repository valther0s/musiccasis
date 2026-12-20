import { randomBytes } from "node:crypto";
import {
  ADMIN_COOKIE,
  COOKIE_MAX_AGE,
  GUEST_COOKIE,
  HOST_COOKIE,
  LEGACY_GUEST_COOKIE,
  cookieName,
  hashToken,
  parseCookie,
  timingSafeEqualStr,
} from "./auth";
import { BadRequestError, BusyError, GuestJoinRequiredError, RoomClosedError, StaffRequiredError } from "./errors";
import type { RoomStore, RoomRow } from "./store";
import { NAME_BAD_RE, type GuestSession, type PasswordHash, type PublicItem, type PublicState, type QueueItem, type Room, type VideoInfo, type Youtube } from "./types";
import { cleanStr, youtubeThumbnail } from "./util";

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
