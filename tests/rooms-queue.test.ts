import { describe, expect, it } from "vitest";
import { GUEST_COOKIE, cookieName, hashToken, parseCookie } from "../lib/auth";
import {
  BadRequestError,
  GuestJoinRequiredError,
  RoomClosedError,
  RoomNotFoundError,
  StaffRequiredError,
} from "../lib/errors";
import {
  addSong,
  adminLogin,
  claimHost,
  clearQueue,
  closeRoomAsStaff,
  hostInvite,
  joinGuest,
  moveSong,
  removeSong,
  sendCmd,
  setAccepting,
  setSongLimit,
  skipSong,
  updatePlayback,
} from "../lib/rooms";
import type { QueueItem, Room } from "../lib/types";
import { makeEnv, req, type Env } from "./helpers";

const ID = "dQw4w9WgXcQ";
const ID2 = "aaaaaaaaaaa";

type YoutubeOverrides = Parameters<typeof makeEnv>[0] extends infer O
  ? O extends { youtube?: infer Y }
    ? Y
    : never
  : never;

const defaultYt = (overrides: YoutubeOverrides = {}): YoutubeOverrides => ({
  videoAgeRatings: async (ids) => Object.fromEntries(ids.map((id) => [id, false])),
  cachedMeta: () => null,
  linkItem: async (id) => ({
    videoId: id,
    title: "Linked Title",
    author: "Linked Author",
    duration: 123,
    thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    art: "",
  }),
  ...overrides,
});

const pairOf = (cookies: string[] | undefined): string => {
  expect(cookies).toBeTruthy();
  return cookies![0].split(";")[0];
};

async function roomWithGuest(youtube: YoutubeOverrides = {}) {
  const env = makeEnv({ youtube: defaultYt(youtube) });
  const claimRes = await claimHost(req(env), { room: "Party", password: "pw" });
  const hostCookie = pairOf(claimRes.cookies);
  const hostSession = (claimRes.body as { hostSession: string }).hostSession;
  const inviteRes = await hostInvite(req(env, { cookie: hostCookie }), "Party", hostSession);
  const pin = (inviteRes.body as { pin: string }).pin;
  const joinRes = await joinGuest(req(env), "Party", { room: "Party", nickname: "Alice", pin });
  const guestCookie = pairOf(joinRes.cookies);
  const token = parseCookie(guestCookie, cookieName("Party", GUEST_COOKIE));
  const guestId = (await env.store.getRoom("Party"))!.data.guest_sessions[hashToken(token)].id;
  return { env, hostCookie, hostSession, pin, guestCookie, guestId };
}

async function adminOf(env: Env): Promise<string> {
  const res = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
  expect(res.status).toBe(200);
  return pairOf(res.cookies);
}

async function mutate(env: Env, fn: (room: Room) => void): Promise<void> {
  const row = (await env.store.getRoom("Party"))!;
  fn(row.data);
  expect(await env.store.updateRoom("Party", row.version, row.data)).toBe(true);
}

const itemOf = (id: string, by: string, nickname = "Alice", duration = 100): QueueItem => ({
  id,
  videoId: ID,
  title: `Song ${id}`,
  author: "Artist",
  thumb: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
  art: "",
  duration,
  by,
  nickname,
  at: 900,
});

describe("addSong", () => {
  it("validates credentials, urls and ids", async () => {
    const { env, guestCookie, hostCookie, hostSession } = await roomWithGuest();
    await expect(addSong(req(env), "Party", {})).rejects.toBeInstanceOf(GuestJoinRequiredError);
    await expect(addSong(req(env), "Party", { role: "admin" })).rejects.toBeInstanceOf(StaffRequiredError);
    await expect(addSong(req(env), "Missing", {})).rejects.toBeInstanceOf(RoomNotFoundError);

    const g = req(env, { cookie: guestCookie });
    expect(await addSong(g, "Party", { url: "https://vimeo.com/123" })).toEqual({
      status: 400,
      body: { error: "ไม่รู้จักลิงก์ YouTube นี้" },
    });
    expect(await addSong(g, "Party", { url: 123 })).toEqual({
      status: 400,
      body: { error: "ไม่รู้จักลิงก์ YouTube นี้" },
    });
    expect(await addSong(g, "Party", {})).toEqual({ status: 400, body: { error: "ไม่มีเพลงให้เพิ่ม" } });
    expect(await addSong(g, "Party", { videoId: "short" })).toEqual({
      status: 400,
      body: { error: "ไม่มีเพลงให้เพิ่ม" },
    });
    void hostCookie;
    void hostSession;
  });

  it("rejects age-restricted songs before writing", async () => {
    const { env, guestCookie } = await roomWithGuest({
      videoAgeRatings: async (ids) => Object.fromEntries(ids.map((id) => [id, true])),
    });
    const row = (await env.store.getRoom("Party"))!;
    const res = await addSong(req(env, { cookie: guestCookie }), "Party", { url: `https://youtu.be/${ID}` });
    expect(res).toEqual({
      status: 422,
      body: { error: "ไม่สามารถเพิ่มวิดีโอนี้ได้ เนื่องจากถูกจำกัดอายุ", code: "age_restricted" },
    });
    expect(await env.store.getRoom("Party")).toEqual(row);
  });

  it("puts the first song into now when the host is active and the queue is empty", async () => {
    const { env, guestCookie, guestId } = await roomWithGuest();
    const before = (await env.store.getRoom("Party"))!;
    const res = await addSong(req(env, { cookie: guestCookie }), "Party", {
      url: `https://www.youtube.com/watch?v=${ID}`,
    });
    expect(res.status).toBe(200);
    const body = res.body as { item: Record<string, unknown>; pos: number };
    expect(body.pos).toBe(0);
    expect(body.item).toMatchObject({
      videoId: ID,
      title: "Linked Title",
      author: "Linked Author",
      duration: 123,
      nickname: "Alice",
      mine: true,
      thumb: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
      art: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
    });
    expect(Object.keys(body.item).sort()).toEqual(
      ["id", "videoId", "title", "author", "thumb", "art", "duration", "nickname", "mine"].sort(),
    );
    const row = (await env.store.getRoom("Party"))!;
    expect(row.data.now).toMatchObject({ id: body.item.id, by: guestId });
    expect(row.data.queue).toEqual([]);
    expect(row.data.playing).toBe(true);
    expect(row.data.pos).toBe(0);
    expect(row.data.at).toBe(1000);
    expect(row.data.dur).toBe(123);
    expect(row.data.seq).toBe(before.data.seq + 1);

    // A second song queues behind the current one.
    const second = await addSong(req(env, { cookie: guestCookie }), "Party", { videoId: ID2 });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ pos: 1, item: { videoId: ID2, mine: true } });
    const after = (await env.store.getRoom("Party"))!;
    expect(after.data.queue).toHaveLength(1);
    expect(after.data.queue[0].videoId).toBe(ID2);
    expect(after.data.now).toMatchObject({ videoId: ID });
  });

  it("uses cached metadata without calling linkItem and falls back to body metadata", async () => {
    let linkCalls = 0;
    const cached = {
      videoId: ID,
      title: "Cached Title",
      author: "Cached Author",
      duration: 50,
      thumb: `https://i.ytimg.com/vi/${ID}/c.jpg`,
      art: `https://i.ytimg.com/vi/${ID}/a.jpg`,
    };
    const { env, guestCookie } = await roomWithGuest({
      cachedMeta: (id) => (id === ID ? cached : null),
      linkItem: async (id) => {
        linkCalls += 1;
        if (id === ID) throw new Error("should not link cached");
        throw new Error("offline");
      },
    });
    await mutate(env, (room) => {
      room.now = itemOf("busy", "other");
      room.queue = [];
    });
    const g = req(env, { cookie: guestCookie });

    const first = await addSong(g, "Party", { videoId: ID, title: "Ignored" });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      pos: 1,
      item: {
        title: "Cached Title",
        author: "Cached Author",
        duration: 50,
        thumb: cached.thumb,
        art: cached.art,
      },
    });
    expect(linkCalls).toBe(0);

    const second = await addSong(g, "Party", {
      videoId: ID2,
      title: "T".repeat(250),
      author: "A".repeat(150),
      duration: 500,
      thumb: "https://i.ytimg.com/vi/aaaaaaaaaaa/hq.jpg",
    });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      item: {
        videoId: ID2,
        title: "T".repeat(200),
        author: "A".repeat(100),
        duration: 500,
        thumb: "https://i.ytimg.com/vi/aaaaaaaaaaa/hq.jpg",
      },
    });
    expect(linkCalls).toBe(1);

    const third = await addSong(g, "Party", { videoId: ID2, duration: 999999 });
    expect(third.body).toMatchObject({
      item: {
        title: `YouTube video ${ID2}`,
        author: "",
        duration: null,
        // body.thumb absent: makeItem sanitizes undefined to the default thumbnail
        thumb: `https://i.ytimg.com/vi/${ID2}/hqdefault.jpg`,
      },
    });
  });

  it("lets staff add while accepting is off and blocks guests", async () => {
    const { env, guestCookie } = await roomWithGuest();
    const admin = await adminOf(env);
    await mutate(env, (room) => {
      room.accepting = false;
      room.now = itemOf("busy", "other");
    });
    const before = (await env.store.getRoom("Party"))!;
    expect(await addSong(req(env, { cookie: guestCookie }), "Party", { videoId: ID })).toEqual({
      status: 403,
      body: { error: "ห้องปิดรับเพลงชั่วคราว" },
    });
    expect(await env.store.getRoom("Party")).toEqual(before);
    const staff = await addSong(req(env, { cookie: admin }), "Party", { videoId: ID, role: "admin" });
    expect(staff.status).toBe(200);
    expect(staff.body).toMatchObject({ item: { mine: false }, pos: 1 });
  });

  it("enforces the guest song limit but lets staff bypass it", async () => {
    const { env, guestCookie } = await roomWithGuest();
    const admin = await adminOf(env);
    await mutate(env, (room) => {
      room.song_limit = 1;
      room.now = itemOf("busy", "other");
    });
    const g = req(env, { cookie: guestCookie });
    expect((await addSong(g, "Party", { videoId: ID })).status).toBe(200);
    expect(await addSong(g, "Party", { videoId: ID2 })).toEqual({
      status: 409,
      body: { error: "คุณมีเพลงรอในคิวถึงลิมิตแล้ว" },
    });
    expect((await addSong(req(env, { cookie: admin }), "Party", { videoId: ID2, role: "admin" })).status).toBe(200);
  });

  it("rejects when the queue is full", async () => {
    const { env, guestCookie } = await roomWithGuest();
    await mutate(env, (room) => {
      room.now = itemOf("busy", "other");
      room.queue = Array.from({ length: 300 }, (_, i) => itemOf(`q${i}`, "other"));
    });
    const before = (await env.store.getRoom("Party"))!;
    expect(await addSong(req(env, { cookie: guestCookie }), "Party", { videoId: ID })).toEqual({
      status: 413,
      body: { error: "คิวเต็มแล้ว" },
    });
    expect(await env.store.getRoom("Party")).toEqual(before);
  });

  it("retries CAS conflicts and adds exactly one item", async () => {
    const { env, guestCookie } = await roomWithGuest();
    await mutate(env, (room) => {
      room.now = itemOf("busy", "other");
    });
    const before = (await env.store.getRoom("Party"))!;
    let conflicts = 1;
    const inner = env.store;
    const wrapped = {
      ...inner,
      async updateRoom(key: string, version: number, data: Room) {
        if (conflicts > 0) {
          conflicts -= 1;
          // Simulate another writer bumping the version before our write lands.
          await inner.updateRoom(key, version, structuredClone(before.data));
          return false;
        }
        return inner.updateRoom(key, version, data);
      },
    };
    const local = { ...env, store: wrapped, deps: { ...env.deps, store: wrapped } };
    const res = await addSong(req(local, { cookie: guestCookie }), "Party", { videoId: ID });
    expect(res.status).toBe(200);
    const row = (await inner.getRoom("Party"))!;
    expect(row.data.queue).toHaveLength(1);
    expect(row.data.queue[0].videoId).toBe(ID);
    expect(row.data.seq).toBe(before.data.seq + 1);
  });

  it("returns 410 when the room closes during the slow age check", async () => {
    let envRef!: Env;
    const { env, guestCookie } = await roomWithGuest({
      videoAgeRatings: async (ids) => {
        const row = (await envRef.store.getRoom("Party"))!;
        row.data.closed = "admin";
        row.data.closed_at = 999;
        await envRef.store.updateRoom("Party", row.version, row.data);
        return Object.fromEntries(ids.map((id) => [id, false]));
      },
    });
    envRef = env;
    await expect(addSong(req(env, { cookie: guestCookie }), "Party", { videoId: ID })).rejects.toBeInstanceOf(
      RoomClosedError,
    );
    const row = (await env.store.getRoom("Party"))!;
    expect(row.data.queue).toEqual([]);
    expect(row.data.now).toBeNull();
  });
});

describe("removeSong and skipSong", () => {
  it("removes only own songs for guests and any song for staff", async () => {
    const { env, guestCookie, guestId } = await roomWithGuest();
    const admin = await adminOf(env);
    await mutate(env, (room) => {
      room.queue = [itemOf("a", guestId), itemOf("b", "other", "Other")];
    });
    const g = req(env, { cookie: guestCookie });
    const before = (await env.store.getRoom("Party"))!;

    expect(await removeSong(g, "Party", { id: "b" })).toEqual({
      status: 403,
      body: { error: "ลบได้เฉพาะเพลงของตัวเองเท่านั้น" },
    });
    expect(await removeSong(g, "Party", { id: "zzz" })).toEqual({
      status: 404,
      body: { error: "ไม่พบเพลงนี้ในคิว" },
    });
    expect(await env.store.getRoom("Party")).toEqual(before);

    const own = await removeSong(g, "Party", { id: "a" });
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ room: "Party", admin: false, mine: 0, seq: before.data.seq + 1 });
    expect((own.body as { queue: { id: string }[] }).queue.map((i) => i.id)).toEqual(["b"]);

    const any = await removeSong(req(env, { cookie: admin }), "Party", { id: "b", role: "admin" });
    expect(any.status).toBe(200);
    expect((any.body as { queue: unknown[] }).queue).toEqual([]);
    expect(any.body).toMatchObject({ mine: 0, admin: true });

    await expect(removeSong(req(env), "Party", { id: "b" })).rejects.toBeInstanceOf(GuestJoinRequiredError);
    await expect(removeSong(req(env, { cookie: guestCookie }), "Party", { id: "b", role: "host" })).rejects.toBeInstanceOf(
      StaffRequiredError,
    );
  });

  it("skips the current song for its owner or staff and validates the id", async () => {
    const { env, guestCookie, guestId } = await roomWithGuest();
    const admin = await adminOf(env);
    await mutate(env, (room) => {
      room.now = itemOf("n1", guestId, "Alice", 100);
      room.queue = [itemOf("q1", "other", "Other", 250)];
    });
    const g = req(env, { cookie: guestCookie });

    expect(await skipSong(g, "Party", { id: "q1" })).toEqual({
      status: 409,
      body: { error: "เพลงนั้นไม่ได้กำลังเล่น" },
    });
    await mutate(env, (room) => {
      room.now = itemOf("n1", "other", "Other");
    });
    expect(await skipSong(g, "Party", { id: "n1" })).toEqual({
      status: 403,
      body: { error: "ข้ามได้เฉพาะเจ้าของเพลง จอใหญ่ หรือผู้ดูแลเท่านั้น" },
    });

    await mutate(env, (room) => {
      room.now = itemOf("n1", guestId, "Alice", 100);
      room.queue = [itemOf("q1", guestId, "Alice", 250)];
      room.playing = true;
      room.dur = 100;
      room.pos = 30;
      room.at = 900;
    });
    const rowBeforeSkip = (await env.store.getRoom("Party"))!;
    const res = await skipSong(g, "Party", { id: "n1" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      room: "Party",
      admin: false,
      mine: 0,
      playback: { playing: true, requestedPlaying: true, pos: 0, at: 1000, dur: 250, revision: 0 },
      seq: rowBeforeSkip.data.seq + 1,
      now: { id: "q1", mine: true },
      queue: [],
    });
    const after = (await env.store.getRoom("Party"))!;
    expect(after.data.now?.id).toBe("q1");
    expect(after.data.queue).toEqual([]);
    expect(after.data.seq).toBe(rowBeforeSkip.data.seq + 1);

    // No current song.
    await mutate(env, (room) => {
      room.now = null;
      room.queue = [];
    });
    expect(await skipSong(g, "Party", {})).toEqual({
      status: 400,
      body: { error: "ยังไม่มีเพลงกำลังเล่นอยู่" },
    });

    // Staff skips anything, with or without an id.
    await mutate(env, (room) => {
      room.now = itemOf("n2", "other", "Other");
      room.queue = [itemOf("n3", guestId)];
    });
    const staffSkip = await skipSong(req(env, { cookie: admin }), "Party", { role: "admin", id: "n2" });
    expect(staffSkip.status).toBe(200);
    expect(staffSkip.body).toMatchObject({ now: { id: "n3", mine: false }, queue: [] });

    await mutate(env, (room) => {
      room.now = itemOf("n4", guestId);
      room.queue = [];
    });
    const noId = await skipSong(g, "Party", {});
    expect(noId.status).toBe(200);
    expect((await env.store.getRoom("Party"))!.data.now).toBeNull();
  });
});

describe("staff queue controls", () => {
  it("moves queue items for staff only with clamping and 404 for unknown ids", async () => {
    const { env, guestCookie, hostCookie, hostSession } = await roomWithGuest();
    const admin = await adminOf(env);
    await mutate(env, (room) => {
      room.queue = [itemOf("a", "x"), itemOf("b", "x"), itemOf("c", "x")];
    });
    await expect(moveSong(req(env, { cookie: guestCookie }), "Party", { id: "b", to: "up" })).rejects.toBeInstanceOf(
      StaffRequiredError,
    );
    await expect(moveSong(req(env), "Party", { id: "b", to: "up" })).rejects.toBeInstanceOf(StaffRequiredError);

    const hostReq = (body: Record<string, unknown>) =>
      moveSong(req(env, { cookie: hostCookie }), "Party", { role: "host", hostSession, ...body });
    expect(await hostReq({ id: "b", to: "up" })).toEqual({ status: 200, body: "ok" });
    expect((await env.store.getRoom("Party"))!.data.queue.map((i) => i.id)).toEqual(["b", "a", "c"]);
    expect(await hostReq({ id: "b", to: "up" })).toEqual({ status: 200, body: "ok" });
    expect((await env.store.getRoom("Party"))!.data.queue.map((i) => i.id)).toEqual(["b", "a", "c"]);
    expect(await hostReq({ id: "b", to: "down" })).toEqual({ status: 200, body: "ok" });
    expect((await env.store.getRoom("Party"))!.data.queue.map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(await hostReq({ id: "c", to: "down" })).toEqual({ status: 200, body: "ok" });
    expect((await env.store.getRoom("Party"))!.data.queue.map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(await moveSong(req(env, { cookie: admin }), "Party", { role: "admin", id: "nope", to: "up" })).toEqual({
      status: 404,
      body: { error: "ไม่พบเพลงนี้ในคิว" },
    });
  });

  it("clears only the queue", async () => {
    const { env, guestCookie } = await roomWithGuest();
    const admin = await adminOf(env);
    await mutate(env, (room) => {
      room.now = itemOf("n", "other");
      room.queue = [itemOf("a", "x"), itemOf("b", "x")];
    });
    await expect(clearQueue(req(env, { cookie: guestCookie }), "Party", {})).rejects.toBeInstanceOf(StaffRequiredError);
    expect(await clearQueue(req(env, { cookie: admin }), "Party", { role: "admin" })).toEqual({
      status: 200,
      body: "ok",
    });
    const room = (await env.store.getRoom("Party"))!.data;
    expect(room.queue).toEqual([]);
    expect(room.now?.id).toBe("n");
  });

  it("toggles accepting with a default of true", async () => {
    const { env, guestCookie } = await roomWithGuest();
    const admin = await adminOf(env);
    await expect(setAccepting(req(env, { cookie: guestCookie }), "Party", {})).rejects.toBeInstanceOf(
      StaffRequiredError,
    );
    expect(await setAccepting(req(env, { cookie: admin }), "Party", { role: "admin", on: false })).toEqual({
      status: 200,
      body: "ok",
    });
    expect((await env.store.getRoom("Party"))!.data.accepting).toBe(false);
    expect(await setAccepting(req(env, { cookie: admin }), "Party", { role: "admin" })).toEqual({
      status: 200,
      body: "ok",
    });
    expect((await env.store.getRoom("Party"))!.data.accepting).toBe(true);
    expect(await setAccepting(req(env, { cookie: admin }), "Party", { role: "admin", on: null })).toEqual({
      status: 200,
      body: "ok",
    });
    expect((await env.store.getRoom("Party"))!.data.accepting).toBe(false);
  });

  it("validates and updates the song limit", async () => {
    const { env, guestCookie } = await roomWithGuest();
    const admin = await adminOf(env);
    const a = req(env, { cookie: admin });
    await expect(setSongLimit(req(env, { cookie: guestCookie }), "Party", { limit: 5 })).rejects.toBeInstanceOf(
      StaffRequiredError,
    );
    for (const limit of [-1, "5", 1.5, 2 ** 53, true, null, undefined, {}]) {
      await expect(setSongLimit(a, "Party", { role: "admin", limit })).rejects.toThrow(
        "ใส่จำนวนเต็มตั้งแต่ 0 ขึ้นไป",
      );
    }
    const before = (await env.store.getRoom("Party"))!;
    const res = await setSongLimit(a, "Party", { role: "admin", limit: 5 });
    expect(res).toEqual({ status: 200, body: { songLimit: 5, seq: before.data.seq + 1 } });
    expect((await env.store.getRoom("Party"))!.data.song_limit).toBe(5);

    const after = (await env.store.getRoom("Party"))!;
    const same = await setSongLimit(a, "Party", { role: "admin", limit: 5 });
    expect(same).toEqual({ status: 200, body: { songLimit: 5, seq: before.data.seq + 1 } });
    expect(await env.store.getRoom("Party")).toEqual(after);

    expect(await setSongLimit(a, "Party", { role: "admin", limit: 0 })).toEqual({
      status: 200,
      body: { songLimit: 0, seq: before.data.seq + 2 },
    });
  });

  it("sends valid host commands and rejects unknown ones", async () => {
    const { env, guestCookie } = await roomWithGuest();
    const admin = await adminOf(env);
    const a = req(env, { cookie: admin });
    await expect(sendCmd(req(env, { cookie: guestCookie }), "Party", { action: "toggle" })).rejects.toBeInstanceOf(
      StaffRequiredError,
    );
    const before = (await env.store.getRoom("Party"))!;
    expect(await sendCmd(a, "Party", { role: "admin", action: "nope" })).toEqual({
      status: 400,
      body: { error: "ไม่รู้จักคำสั่งนี้" },
    });
    expect(await sendCmd(a, "Party", { role: "admin" })).toEqual({
      status: 400,
      body: { error: "ไม่รู้จักคำสั่งนี้" },
    });
    expect(await env.store.getRoom("Party")).toEqual(before);

    let seq = before.data.seq;
    const actions = ["toggle", "restart", "volup", "voldown", "fullscreen"];
    for (let i = 0; i < actions.length; i++) {
      expect(await sendCmd(a, "Party", { role: "admin", action: actions[i] })).toEqual({ status: 200, body: "ok" });
      seq += 1;
      const room = (await env.store.getRoom("Party"))!.data;
      expect(room.cmd).toBe(actions[i]);
      expect(room.cmd_seq).toBe(before.data.cmd_seq + i + 1);
      expect(room.seq).toBe(seq);
    }
  });

  it("closes the room as staff", async () => {
    const { env, guestCookie, guestId } = await roomWithGuest();
    const admin = await adminOf(env);
    await mutate(env, (room) => {
      room.queue = [itemOf("q", guestId)];
      room.now = itemOf("n", guestId);
      room.playing = true;
    });
    await expect(closeRoomAsStaff(req(env, { cookie: guestCookie }), "Party", {})).rejects.toBeInstanceOf(
      StaffRequiredError,
    );
    expect(await closeRoomAsStaff(req(env, { cookie: admin }), "Party", { role: "admin" })).toEqual({
      status: 200,
      body: "ok",
    });
    const room = (await env.store.getRoom("Party"))!.data;
    expect(room).toMatchObject({
      closed: "admin",
      closed_at: 1000,
      playing: false,
      now: null,
      queue: [],
      guest_sessions: {},
      seen: {},
      host_token_hash: "",
      host_session: "",
      host_expires_at: 0,
      admins: {},
      guest_invite: "",
    });
    await expect(closeRoomAsStaff(req(env, { cookie: admin }), "Party", { role: "admin" })).rejects.toBeInstanceOf(
      RoomClosedError,
    );
    await expect(closeRoomAsStaff(req(env), "Missing", {})).rejects.toBeInstanceOf(RoomNotFoundError);
  });
});

describe("updatePlayback", () => {
  async function playbackRoom(overrides: Partial<Room> = {}) {
    const ctx = await roomWithGuest();
    await mutate(ctx.env, (room) => {
      Object.assign(room, {
        host_seen: 900,
        now: itemOf("n1", "other", "Other", 200),
        queue: [itemOf("n2", "other", "Other", 150)],
        playing: true,
        pos: 10,
        at: 990,
        dur: 200,
        fullscreen: false,
        playback_revision: 0,
        play_guard_until: 0,
        ...overrides,
      });
    });
    const call = (body: Record<string, unknown>, opts: { cookie?: string | null; key?: string } = {}) =>
      updatePlayback(
        req(ctx.env, { cookie: opts.cookie === undefined ? ctx.hostCookie : opts.cookie }),
        opts.key ?? "Party",
        { room: "Party", hostSession: ctx.hostSession, ...body },
      );
    return { ...ctx, call };
  }

  it("rejects unauthorized callers, missing rooms and closed rooms", async () => {
    const { call } = await playbackRoom();
    expect(await call({ pos: 10 }, { cookie: null })).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });
    expect(await call({ pos: 10, hostSession: "wrong" })).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });
    expect(await call({ pos: 10 }, { key: "Missing" })).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });
    const closed = await playbackRoom();
    await mutate(closed.env, (room) => {
      room.closed = "admin";
      room.closed_at = 900;
    });
    await expect(closed.call({ pos: 10 })).rejects.toBeInstanceOf(RoomClosedError);
  });

  it("records position reports without bumping seq, and bumps on seek jumps", async () => {
    const { call, env } = await playbackRoom();
    const before = (await env.store.getRoom("Party"))!;
    expect(await call({ id: "n1", revision: 0, pos: 20.5, dur: 200 })).toEqual({ status: 200, body: "ok" });
    const row = (await env.store.getRoom("Party"))!;
    expect(row.data).toMatchObject({ pos: 20.5, at: 1000, dur: 200, host_seen: 1000, seq: before.data.seq });
    expect(row.version).toBe(before.version + 1);

    expect(await call({ id: "n1", revision: 0, pos: 50 })).toEqual({ status: 200, body: "ok" });
    const jumped = (await env.store.getRoom("Party"))!;
    expect(jumped.data.pos).toBe(50);
    expect(jumped.data.seq).toBe(before.data.seq + 1);
  });

  it("applies control reports by revision and ignores stale or mismatched ones", async () => {
    const { call, env } = await playbackRoom();
    const before = (await env.store.getRoom("Party"))!;
    expect(await call({ id: "n1", revision: 1, playing: false, pos: 20 })).toEqual({ status: 200, body: "ok" });
    let row = (await env.store.getRoom("Party"))!;
    expect(row.data.playing).toBe(false);
    expect(row.data.playback_revision).toBe(1);
    expect(row.data.seq).toBe(before.data.seq + 1);

    // Equal and lower control revisions are ignored.
    for (const revision of [1, 0]) {
      expect(await call({ id: "n1", revision, playing: true, pos: 5 })).toEqual({ status: 200, body: "ok" });
      row = (await env.store.getRoom("Party"))!;
      expect(row.data.playing).toBe(false);
      expect(row.data.playback_revision).toBe(1);
      expect(row.data.pos).toBe(20);
      expect(row.data.seq).toBe(before.data.seq + 1);
    }

    // Non-control report with the wrong revision is ignored.
    expect(await call({ id: "n1", revision: 2, pos: 99 })).toEqual({ status: 200, body: "ok" });
    row = (await env.store.getRoom("Party"))!;
    expect(row.data.pos).toBe(20);

    // Report for another song is ignored.
    expect(await call({ id: "other", revision: 2, playing: true, pos: 99 })).toEqual({ status: 200, body: "ok" });
    row = (await env.store.getRoom("Party"))!;
    expect(row.data.playing).toBe(false);
    expect(row.data.playback_revision).toBe(1);
    expect(row.data.pos).toBe(20);

    // Next control revision applies.
    expect(await call({ id: "n1", revision: 2, playing: true, pos: 20 })).toEqual({ status: 200, body: "ok" });
    row = (await env.store.getRoom("Party"))!;
    expect(row.data.playing).toBe(true);
    expect(row.data.playback_revision).toBe(2);
  });

  it("rejects malformed playback data", async () => {
    const { call } = await playbackRoom();
    const bad: Record<string, unknown>[] = [
      { id: "n1", revision: -1 },
      { id: "n1", revision: "1" },
      { id: "n1", revision: 1.5 },
      { revision: 0 },
      { id: "n1", revision: 0, pos: "abc" },
      { id: "n1", revision: 0, pos: " " },
      { id: "n1", revision: 0, dur: "  " },
      { id: "n1", revision: 0, pos: Infinity },
      { id: "n1", revision: 0, pos: {} },
      { id: "n1", revision: 0, dur: -1 },
      { id: "n1", revision: 0, dur: NaN },
    ];
    for (const body of bad) {
      await expect(call(body), JSON.stringify(body) + String(body.pos)).rejects.toBeInstanceOf(BadRequestError);
      await expect(call(body)).rejects.toThrow("ข้อมูลการเล่นไม่ถูกต้อง");
    }
  });

  it("guards transient pauses during the play guard window", async () => {
    const { call, env } = await playbackRoom({ play_guard_until: 1010, playing: true });
    expect(await call({ playing: false, pos: 1 })).toEqual({ status: 200, body: "ok" });
    let row = (await env.store.getRoom("Party"))!;
    expect(row.data.playing).toBe(true);

    // Outside the guard window the pause applies.
    const late = await playbackRoom({ play_guard_until: 990, playing: true });
    expect(await late.call({ playing: false, pos: 1 })).toEqual({ status: 200, body: "ok" });
    row = (await late.env.store.getRoom("Party"))!;
    expect(row.data.playing).toBe(false);

    // At/after pos 3 the guard does not apply either.
    const moved = await playbackRoom({ play_guard_until: 1010, playing: true });
    expect(await moved.call({ playing: false, pos: 3 })).toEqual({ status: 200, body: "ok" });
    row = (await moved.env.store.getRoom("Party"))!;
    expect(row.data.playing).toBe(false);
  });

  it("toggles fullscreen and bumps on change", async () => {
    const { call, env } = await playbackRoom();
    const before = (await env.store.getRoom("Party"))!;
    expect(await call({ fullscreen: true })).toEqual({ status: 200, body: "ok" });
    let row = (await env.store.getRoom("Party"))!;
    expect(row.data.fullscreen).toBe(true);
    expect(row.data.seq).toBe(before.data.seq + 1);

    expect(await call({ fullscreen: true })).toEqual({ status: 200, body: "ok" });
    row = (await env.store.getRoom("Party"))!;
    expect(row.data.seq).toBe(before.data.seq + 1);
  });

  it("records errors in last_skip and advances the queue on ended", async () => {
    const { call, env } = await playbackRoom();
    const before = (await env.store.getRoom("Party"))!;
    expect(await call({ error: true })).toEqual({ status: 200, body: "ok" });
    let row = (await env.store.getRoom("Party"))!;
    expect(row.data.last_skip).toEqual({ at: 1000 });
    expect(row.data.seq).toBe(before.data.seq + 1);

    expect(await call({ ended: true })).toEqual({ status: 200, body: "ok" });
    row = (await env.store.getRoom("Party"))!;
    expect(row.data.now?.id).toBe("n2");
    expect(row.data.queue).toEqual([]);
    expect(row.data.playing).toBe(true);
    expect(row.data.pos).toBe(0);
    expect(row.data.at).toBe(1000);
    expect(row.data.dur).toBe(150);
    expect(row.data.play_guard_until).toBe(1008);
    expect(row.data.seq).toBe(before.data.seq + 2);

    // error/ended without a current song do nothing.
    await mutate(env, (room) => {
      room.now = null;
      room.last_skip = null;
    });
    const empty = (await env.store.getRoom("Party"))!;
    expect(await call({ error: true, ended: true })).toEqual({ status: 200, body: "ok" });
    row = (await env.store.getRoom("Party"))!;
    expect(row.data.last_skip).toBeNull();
    expect(row.data.now).toBeNull();
    expect(row.data.seq).toBe(empty.data.seq);
    expect(row.data.host_seen).toBe(1000);
  });
});
