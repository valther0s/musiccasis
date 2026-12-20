import { describe, expect, it } from "vitest";
import {
  ADMIN_COOKIE,
  COOKIE_MAX_AGE,
  GUEST_COOKIE,
  HOST_COOKIE,
  LEGACY_GUEST_COOKIE,
  authCookie,
  cookieName,
  hashToken,
} from "../lib/auth";
import { BusyError, BadRequestError, GuestJoinRequiredError, RoomClosedError, StaffRequiredError } from "../lib/errors";
import {
  HOST_TIMEOUT,
  advance,
  closeRoom,
  cookieKey,
  currentGuest,
  decorated,
  effectivePlaying,
  guestKey,
  guestNickname,
  guestsOnline,
  hostActive,
  hostSessionValid,
  isAdmin,
  isHost,
  makeItem,
  newRoom,
  participant,
  publicState,
  queuedBy,
  requireStaff,
  roomKey,
  touchGuest,
  transactRoom,
  validName,
} from "../lib/rooms";
import { createMemoryStore, type RoomStore } from "../lib/store";
import type { GuestSession, QueueItem, Room, VideoInfo, Youtube } from "../lib/types";
import { makeRoom } from "./fixtures";

const fakeYoutube: Youtube = {
  search: async () => [],
  extractVideoId: () => null,
  isValidVideoId: (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id),
  videoAgeRatings: async () => ({}),
  cachedMeta: () => null,
  storeMeta: () => {},
  linkItem: async () => {
    throw new Error("not used");
  },
};

const item = (overrides: Partial<QueueItem> = {}): QueueItem => ({
  id: "item1",
  videoId: "dQw4w9WgXcQ",
  title: "Song",
  author: "Artist",
  thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
  art: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
  duration: 200,
  by: "g1",
  nickname: "Guest",
  at: 900,
  ...overrides,
});

const guest = (overrides: Partial<GuestSession> = {}): GuestSession => ({
  id: "g1",
  nickname: "Guest",
  expires_at: 5000,
  ...overrides,
});

describe("roomKey / validName", () => {
  it("trims and slices room names", () => {
    expect(roomKey("  Party  ")).toBe("Party");
    expect(roomKey("a".repeat(41))).toBe("a".repeat(40));
    expect(roomKey(123)).toBe("");
    expect(roomKey(null)).toBe("");
    expect(roomKey(undefined)).toBe("");
    expect(roomKey({})).toBe("");
  });

  it("validates names", () => {
    for (const good of ["ปาร์ตี้", "A b", "a".repeat(40), ".a", "a.b"]) expect(validName(good)).toBe(true);
    for (const bad of ["", " ", "a".repeat(41), "a/b", "a?b", "...", "..", "\u0001", "\ud800", "a#b", "a`b"]) {
      expect(validName(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("state helpers", () => {
  it("computes guests online and host state", () => {
    const room = makeRoom("r", {
      host_token_hash: "hash",
      host_expires_at: 1100,
      host_seen: 980,
      seen: { a: 940, b: 900, c: 1000 },
    });
    expect(guestsOnline(room, 1000)).toBe(2); // a: 60s old ok; b: 100s stale; c: fresh
    expect(hostSessionValid(room, 1000)).toBe(true);
    expect(hostSessionValid(room, 1100)).toBe(false);
    expect(hostSessionValid(makeRoom("x"), 1000)).toBe(false);
    expect(hostActive(room, 1000)).toBe(true); // 20s ago
    expect(hostActive(room, 1025)).toBe(false); // 45s ago exactly
  });

  it("computes effective playing", () => {
    const base = makeRoom("r", {
      host_token_hash: "h",
      host_expires_at: 2000,
      host_seen: 995,
      now: item(),
      playing: true,
      at: 990,
    });
    expect(effectivePlaying(base, 1000)).toBe(true);
    expect(effectivePlaying({ ...base, playing: false }, 1000)).toBe(false);
    expect(effectivePlaying({ ...base, now: null }, 1000)).toBe(false);
    expect(effectivePlaying(base, 1030)).toBe(false); // host inactive (>45s since host_seen)
    expect(effectivePlaying({ ...base, host_seen: 1000, at: 986 }, 1000)).toBe(false); // 14s since at
    expect(effectivePlaying({ ...base, host_seen: 1000, at: 986.1 }, 1000)).toBe(true);
  });

  it("decorates items and counts queued songs", () => {
    const it = item({ art: "" });
    expect(decorated(it, "g1")).toEqual({
      id: "item1",
      videoId: "dQw4w9WgXcQ",
      title: "Song",
      author: "Artist",
      thumb: it.thumb,
      art: it.thumb,
      duration: 200,
      nickname: "Guest",
      mine: true,
    });
    expect(decorated(it, "other").mine).toBe(false);
    expect(decorated(it, "").mine).toBe(false);
    const room = makeRoom("r", { queue: [item({ id: "a", by: "g1" }), item({ id: "b", by: "g2" }), item({ id: "c", by: "g1" })] });
    expect(queuedBy(room, "g1")).toBe(2);
    expect(queuedBy(room, "nobody")).toBe(0);
  });

  it("builds publicState with exact keys and no secrets", () => {
    const room = makeRoom("room", {
      password: { salt: "aa".repeat(16), hash: "bb".repeat(32) },
      host_token_hash: "secret-host-token-hash",
      host_session: "sess",
      host_expires_at: 5000,
      host_seen: 995,
      queue: [item({ id: "q1", by: "g1" }), item({ id: "q2", by: "g2", nickname: "Two" })],
      now: item({ id: "n1", by: "g2", duration: 180 }),
      playing: true,
      pos: 12.5,
      at: 990,
      dur: 0,
      admins: { [hashToken("admin-raw")]: 990 },
      guest_invite: "encrypted-invite",
      guest_sessions: { [hashToken("guest-raw")]: guest({ expires_at: 5000 }) },
      seen: { g1: 995 },
      cmd: "play",
      cmd_seq: 3,
      last_skip: { at: 950 },
      accepting: false,
      song_limit: 2,
      fullscreen: true,
      seq: 7,
      playback_revision: 4,
    });
    const state = publicState(room, guest(), 1000);
    expect(Object.keys(state).sort()).toEqual(
      [
        "room",
        "closed",
        "guests",
        "hostActive",
        "nickname",
        "now",
        "queue",
        "mine",
        "playback",
        "cmd",
        "lastSkip",
        "accepting",
        "songLimit",
        "fullscreen",
        "seq",
      ].sort(),
    );
    expect(Object.keys(state.playback).sort()).toEqual(["playing", "requestedPlaying", "revision", "pos", "at", "dur"].sort());
    expect(Object.keys(state.cmd).sort()).toEqual(["action", "seq"]);
    expect(Object.keys(state.now!).sort()).toEqual(
      ["id", "videoId", "title", "author", "thumb", "art", "duration", "nickname", "mine"].sort(),
    );
    expect(state).toMatchObject({
      room: "room",
      closed: null,
      guests: 1,
      hostActive: true,
      nickname: "Guest",
      mine: 1,
      accepting: false,
      songLimit: 2,
      fullscreen: true,
      seq: 7,
      cmd: { action: "play", seq: 3 },
      lastSkip: { at: 950 },
    });
    expect(state.playback).toEqual({ playing: true, requestedPlaying: true, revision: 4, pos: 12.5, at: 990, dur: 180 });
    expect(state.now!.mine).toBe(false);
    expect(state.queue[0].mine).toBe(true);
    const json = JSON.stringify(state);
    for (const secret of ["password", "host_token_hash", "admins", "guest_sessions", "seen", "guest_invite"]) {
      expect(json).not.toContain(secret);
    }
    expect(publicState(makeRoom("r"), null, 1000).nickname).toBe("");
    expect(publicState(makeRoom("r"), null, 1000).playback.dur).toBe(0);
  });

  it("advances the queue and guards playback", () => {
    const q1 = item({ id: "q1", duration: 111 });
    const q2 = item({ id: "q2", duration: 222 });
    const room = makeRoom("r", { queue: [q1, q2], playing: false, pos: 30, at: 10 });
    advance(room, 1000);
    expect(room.play_guard_until).toBe(1008);
    expect(room.now).toBe(q1);
    expect(room.queue).toEqual([q2]);
    expect(room.playing).toBe(true);
    expect(room.dur).toBe(111);
    expect(room.pos).toBe(0);
    expect(room.at).toBe(1000);
    advance(room, 1010);
    expect(room.now).toEqual(q2);
    expect(room.dur).toBe(222);
    advance(room, 1020);
    expect(room.now).toBeNull();
    expect(room.playing).toBe(false);
    expect(room.dur).toBe(0);
    expect(room.pos).toBe(0);
    expect(room.at).toBe(1020);
    expect(room.queue).toEqual([]);
  });

  it("closes a room once and clears transient state", () => {
    const room = makeRoom("r", {
      queue: [item()],
      now: item(),
      playing: true,
      cmd: "pause",
      host_token_hash: "h",
      host_session: "s",
      host_expires_at: 5000,
      admins: { a: 1 },
      guest_sessions: { g: guest() },
      seen: { g1: 995 },
      guest_invite: "inv",
      seq: 2,
      closed: null,
      closed_at: null,
    });
    expect(closeRoom(room, "admin", 1000)).toBe("admin");
    expect(room.closed).toBe("admin");
    expect(room.closed_at).toBe(1000);
    expect(room.seq).toBe(3);
    expect(room.playing).toBe(false);
    expect(room.now).toBeNull();
    expect(room.queue).toEqual([]);
    expect(room.guest_invite).toBe("");
    expect(room.guest_sessions).toEqual({});
    expect(room.host_token_hash).toBe("");
    expect(room.host_session).toBe("");
    expect(room.host_expires_at).toBe(0);
    expect(room.admins).toEqual({});
    expect(room.seen).toEqual({});
    expect(closeRoom(room, "other", 2000)).toBe("admin");
    expect(room.closed_at).toBe(1000);
    expect(room.seq).toBe(3);
  });

  it("makes items with sanitized thumbnails and distinct ids", () => {
    const info: VideoInfo = {
      videoId: "dQw4w9WgXcQ",
      title: "Song",
      author: "Artist",
      duration: 200,
      thumb: "http://evil.example/thumb.jpg",
      art: "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
    };
    const g = guest();
    const a = makeItem(info, g, 1000);
    const b = makeItem(info, g, 1000);
    expect(a.id).not.toBe(b.id);
    expect(a).toEqual({
      id: expect.any(String),
      videoId: "dQw4w9WgXcQ",
      title: "Song",
      author: "Artist",
      thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      art: "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
      duration: 200,
      by: "g1",
      nickname: "Guest",
      at: 1000,
    });
    expect(a.id).toHaveLength(8);
    const anon = makeItem({ ...info, thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hq.jpg", art: "" }, null, 1000);
    expect(anon.by).toBe("");
    expect(anon.nickname).toBe("");
    expect(anon.art).toBe("https://i.ytimg.com/vi/dQw4w9WgXcQ/hq.jpg");
  });

  it("validates guest nicknames", () => {
    expect(guestNickname({ nickname: "  Alice  " })).toBe("Alice");
    expect(guestNickname({ nickname: "ก".repeat(24) })).toBe("ก".repeat(24));
    for (const body of [{}, { nickname: "" }, { nickname: "   " }, { nickname: "a".repeat(25) }, { nickname: 123 }]) {
      expect(() => guestNickname(body)).toThrow(BadRequestError);
      expect(() => guestNickname(body)).toThrow("ใส่ชื่อเล่น 1–24 ตัวอักษร");
    }
  });

  it("creates fresh rooms with Python defaults", () => {
    const room = newRoom("party", { salt: "s", hash: "h" }, 1000);
    expect(room).toMatchObject({
      key: "party",
      password: { salt: "s", hash: "h" },
      host_token_hash: "",
      host_session: "",
      host_expires_at: 0,
      host_seen: 1000,
      queue: [],
      now: null,
      playing: false,
      pos: 0,
      at: 1000,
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
      created_at: 1000,
      closed: null,
      closed_at: null,
    });
  });

  it("touches guest presence only for a non-empty client id", () => {
    const room = makeRoom("r");
    touchGuest(room, "", 1000);
    expect(room.seen).toEqual({});
    touchGuest(room, "g1", 1000);
    expect(room.seen).toEqual({ g1: 1000 });
  });
});

describe("cookie and role glue", () => {
  const now = 1000;
  const hostRaw = "h".repeat(43);
  const adminRaw = "a".repeat(43);
  const guestRaw = "g".repeat(43);
  const legacyRaw = "l".repeat(43);

  it("hashes cookie tokens by room prefix", () => {
    const room = makeRoom("Party");
    const header = `${cookieName("Party", HOST_COOKIE)}=${hostRaw}`;
    expect(cookieKey(room, HOST_COOKIE, header)).toBe(hashToken(hostRaw));
    expect(cookieKey(room, HOST_COOKIE, null)).toBe("");
    expect(cookieKey(room, HOST_COOKIE, `${cookieName("Other", HOST_COOKIE)}=${hostRaw}`)).toBe("");
  });

  it("checks host cookies, sessions and expiry", () => {
    const room = makeRoom("Party", {
      host_token_hash: hashToken(hostRaw),
      host_session: "sess1",
      host_expires_at: now + 100,
      host_seen: now,
    });
    const header = `${cookieName("Party", HOST_COOKIE)}=${hostRaw}`;
    expect(isHost(room, header, null, now)).toBe(true);
    expect(isHost(room, header, "sess1", now)).toBe(true);
    expect(isHost(room, header, "other", now)).toBe(false);
    expect(isHost(room, header, "", now)).toBe(false);
    expect(isHost(room, null, "sess1", now)).toBe(false);
    expect(isHost(room, header, null, now + 100)).toBe(false);
    expect(isHost({ ...room, host_token_hash: "" }, header, null, now)).toBe(false);
  });

  it("checks admin cookies and expiry", () => {
    const room = makeRoom("Party", { admins: { [hashToken(adminRaw)]: now - 10 } });
    const header = `${cookieName("Party", ADMIN_COOKIE)}=${adminRaw}`;
    expect(isAdmin(room, header, now)).toBe(true);
    expect(isAdmin(room, null, now)).toBe(false);
    expect(isAdmin(room, header, now + COOKIE_MAX_AGE)).toBe(false);
    expect(isAdmin(room, `${cookieName("Party", ADMIN_COOKIE)}=${"x".repeat(43)}`, now)).toBe(false);
  });

  it("migrates legacy guest cookies only when flagged", () => {
    const legacyKey = hashToken(legacyRaw);
    const room = makeRoom("Party", {
      guest_sessions: {
        [legacyKey]: guest({ id: legacyKey, legacy_cookie: true }),
      },
    });
    const legacyHeader = `${cookieName("Party", LEGACY_GUEST_COOKIE)}=${legacyRaw}`;
    expect(guestKey(room, legacyHeader)).toBe(legacyKey);
    expect(currentGuest(room, legacyHeader, now)?.id).toBe(legacyKey);
    const unflagged = makeRoom("Party", {
      guest_sessions: { [legacyKey]: guest({ id: legacyKey }) },
    });
    expect(guestKey(unflagged, legacyHeader)).toBe("");
    const newHeader = `${cookieName("Party", GUEST_COOKIE)}=${guestRaw}`;
    const newKey = hashToken(guestRaw);
    const both = makeRoom("Party", {
      guest_sessions: { [legacyKey]: guest({ id: legacyKey, legacy_cookie: true }), [newKey]: guest({ id: "new" }) },
    });
    expect(guestKey(both, `${newHeader}; ${legacyHeader}`)).toBe(newKey);
    expect(currentGuest(both, `${newHeader}; ${legacyHeader}`, now)?.id).toBe("new");
    expect(currentGuest(both, newHeader, now + 5000)).toBeNull();
  });

  it("enforces participant rules in Python order", () => {
    const hostRaw = "h".repeat(43);
    const adminRaw = "a".repeat(43);
    const room = makeRoom("Party", {
      host_token_hash: hashToken(hostRaw),
      host_session: "sess1",
      host_expires_at: now + 100,
      host_seen: now,
      admins: { [hashToken(adminRaw)]: now - 1 },
      guest_sessions: { [hashToken(guestRaw)]: guest({ expires_at: now + 100 }) },
    });
    const hostHeader = `${cookieName("Party", HOST_COOKIE)}=${hostRaw}`;
    const adminHeader = `${cookieName("Party", ADMIN_COOKIE)}=${adminRaw}`;
    const guestHeader = `${cookieName("Party", GUEST_COOKIE)}=${guestRaw}`;

    expect(() => participant({ ...room, closed: "admin" }, guestHeader, {}, now)).toThrow(RoomClosedError);
    expect(() => participant(room, null, {}, now)).toThrow(GuestJoinRequiredError);
    expect(() => participant(room, guestHeader, { role: "admin" }, now)).toThrow(StaffRequiredError);
    expect(() => participant(room, guestHeader, { role: "host", hostSession: "" }, now)).toThrow(StaffRequiredError);
    expect(() => requireStaff(room, hostHeader, { role: "host", hostSession: "wrong" }, now)).toThrow(StaffRequiredError);
    expect(requireStaff(room, hostHeader, { role: "host", hostSession: "sess1" }, now)).toBeUndefined();
    expect(requireStaff(room, adminHeader, { role: "admin" }, now)).toBeUndefined();
    expect(participant(room, guestHeader, {}, now).staff).toBe(false);
    expect(participant(room, guestHeader, {}, now).guest?.id).toBe("g1");
    expect(participant(room, hostHeader, { role: "host", hostSession: "sess1" }, now)).toEqual({ guest: null, staff: true });
    expect(participant(room, adminHeader, { role: "admin" }, now)).toEqual({ guest: null, staff: true });
  });
});

describe("transactRoom", () => {
  const setup = (store: RoomStore) => {
    let now = 1000;
    const deps = { store, youtube: fakeYoutube, secret: "test-secret", now: () => now };
    return { deps, setNow: (n: number) => (now = n) };
  };

  it("returns the result without writing when write is false", async () => {
    const store = createMemoryStore([makeRoom("r")]);
    const { deps } = setup(store);
    let calls = 0;
    const result = await transactRoom(deps, "r", (row) => {
      calls += 1;
      expect(row?.data.key).toBe("r");
      return { write: false, result: "no-write" };
    });
    expect(result).toBe("no-write");
    expect(calls).toBe(1);
    expect((await store.getRoom("r"))?.version).toBe(0);
  });

  it("inserts when there is no row and writes with the row version otherwise", async () => {
    const store = createMemoryStore();
    const { deps } = setup(store);
    const created = await transactRoom(deps, "new", (row) => {
      expect(row).toBeNull();
      return { write: true, room: newRoom("new", { salt: "s", hash: "h" }, 1000), result: "created" };
    });
    expect(created).toBe("created");
    expect((await store.getRoom("new"))?.version).toBe(0);

    const updated = await transactRoom(deps, "new", (row) => {
      const room = row!.data;
      room.seq += 1;
      return { write: true, room, result: room.seq };
    });
    expect(updated).toBe(1);
    expect((await store.getRoom("new"))?.version).toBe(1);
    expect((await store.getRoom("new"))?.data.seq).toBe(1);
  });

  it("retries an insert conflict and succeeds when the row appears", async () => {
    const inner = createMemoryStore();
    const store: RoomStore = {
      ...inner,
      getRoom: (key) => inner.getRoom(key),
      async insertRoom(key, data) {
        // Simulate another writer creating the room between read and insert.
        if (!(await inner.getRoom(key))) await inner.insertRoom(key, makeRoom(key, { seq: 7 }));
        return inner.insertRoom(key, data);
      },
    };
    const { deps } = setup(store);
    let calls = 0;
    const result = await transactRoom(deps, "r", (row) => {
      calls += 1;
      if (!row) return { write: true, room: makeRoom("r"), result: "created" };
      return { write: false, result: `existing:${row.data.seq}` };
    });
    expect(result).toBe("existing:7");
    expect(calls).toBe(2);
    expect((await inner.getRoom("r"))?.data.seq).toBe(7);
  });

  it("retries an update conflict and returns the second result", async () => {
    const inner = createMemoryStore([makeRoom("r", { seq: 0 })]);
    let conflictsLeft = 1;
    const store: RoomStore = {
      ...inner,
      async updateRoom(key, expectedVersion, data) {
        if (conflictsLeft > 0) {
          conflictsLeft -= 1;
          // Another writer bumps the version first.
          await inner.updateRoom(key, expectedVersion, makeRoom(key, { seq: 50 }));
          return false;
        }
        return inner.updateRoom(key, expectedVersion, data);
      },
    };
    const { deps } = setup(store);
    let calls = 0;
    const result = await transactRoom(deps, "r", (row) => {
      calls += 1;
      const room = row!.data;
      room.seq += 1;
      return { write: true, room, result: room.seq };
    });
    expect(result).toBe(51);
    expect(calls).toBe(2);
    expect((await inner.getRoom("r"))?.data.seq).toBe(51);
  });

  it("throws BusyError after all retries conflict", async () => {
    const inner = createMemoryStore([makeRoom("r")]);
    const store: RoomStore = {
      ...inner,
      updateRoom: async () => false,
    };
    const { deps } = setup(store);
    let calls = 0;
    await expect(
      transactRoom(
        deps,
        "r",
        (row) => {
          calls += 1;
          return { write: true, room: row!.data, result: "never" };
        },
        2,
      ),
    ).rejects.toBeInstanceOf(BusyError);
    expect(calls).toBe(3);
  });

  it("propagates operation errors without retrying", async () => {
    const store = createMemoryStore([makeRoom("r")]);
    const { deps } = setup(store);
    let calls = 0;
    await expect(
      transactRoom(deps, "r", () => {
        calls += 1;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });
});
