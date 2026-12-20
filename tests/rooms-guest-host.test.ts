import { describe, expect, it } from "vitest";
import {
  ADMIN_COOKIE,
  COOKIE_MAX_AGE,
  GUEST_COOKIE,
  HOST_COOKIE,
  LEGACY_GUEST_COOKIE,
  authCookie,
  cookieName,
  decryptInvite,
  hashToken,
  parseCookie,
} from "../lib/auth";
import {
  BadRequestError,
  GuestJoinRequiredError,
  RoomClosedError,
  RoomNotFoundError,
} from "../lib/errors";
import { qrSvg } from "../lib/qr";
import {
  GUEST_STALE,
  adminCheck,
  adminLogin,
  adminLogout,
  claimHost,
  getRoomState,
  guestNickname,
  hostCheck,
  hostInvite,
  joinGuest,
  leaveGuest,
  renameGuest,
  searchSongs,
} from "../lib/rooms";
import { createMemoryStore } from "../lib/store";
import type { Room } from "../lib/types";
import { PUBLIC, SECRET, cookieHeaderFor, makeEnv, req, type Env } from "./helpers";
import { makeRoom } from "./fixtures";

const pairOf = (cookies: string[] | undefined): string => {
  expect(cookies).toBeTruthy();
  return cookieHeaderFor(cookies![0]);
};

async function claim(env: Env, key = "Party", password = "pw", extra: Record<string, unknown> = {}) {
  const res = await claimHost(req(env), { room: key, password, ...extra });
  const body = res.body as { room: string; cmdSeq: number; hostSession: string; created: boolean; joinUrl: string };
  const cookie = pairOf(res.cookies);
  return { res, body, cookie, hostCookie: cookie, hostSession: body.hostSession };
}

async function withHost(env: Env, key = "Party", password = "pw") {
  const c = await claim(env, key, password);
  return { ...c, key, password };
}

async function inviteFor(env: Env, h: { key: string; hostCookie: string; hostSession: string }) {
  const res = await hostInvite(req(env, { cookie: h.hostCookie }), h.key, h.hostSession);
  return res.body as { pin: string; qr: string };
}

async function join(env: Env, key: string, pin: string, nickname = "Guest") {
  const res = await joinGuest(req(env), key, { room: key, nickname, pin });
  return { res, cookie: pairOf(res.cookies) };
}

describe("claimHost", () => {
  it("rejects invalid names and empty passwords", async () => {
    const env = makeEnv();
    await expect(claimHost(req(env), { room: "a/b", password: "pw" })).rejects.toThrow(BadRequestError);
    await expect(claimHost(req(env), { room: "a/b", password: "pw" })).rejects.toThrow(
      "ชื่อห้องใช้ได้ 1-40 ตัวอักษร ห้ามมีอักขระพัง URL เช่น / ? # % & = + : ; \" < > | และห้ามเป็นจุดล้วน",
    );
    await expect(claimHost(req(env), { room: "Party", password: "" })).rejects.toThrow("ต้องตั้งรหัสผ่าน");
    await expect(claimHost(req(env), { room: "Party", password: 123 })).rejects.toThrow("ต้องตั้งรหัสผ่าน");
  });

  it("creates a room with a hashed password, host token hash and session cookie", async () => {
    const env = makeEnv();
    const { res, body, cookie } = await claim(env, "  Party  ", "secret");
    expect(res.status).toBe(200);
    expect(body).toEqual({
      room: "Party",
      cmdSeq: 0,
      hostSession: expect.any(String),
      created: true,
      joinUrl: `${PUBLIC}/r/Party`,
    });
    const raw = parseCookie(cookie, cookieName("Party", HOST_COOKIE));
    expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.cookies![0]).toBe(authCookie(cookieName("Party", HOST_COOKIE), raw));

    const row = (await env.store.getRoom("Party"))!;
    expect(row.data.password.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(row.data.password.hash).toMatch(/^[0-9a-f]{128}$/);
    expect(row.data.password.hash).not.toContain("secret");
    expect(row.data.host_token_hash).toBe(hashToken(raw));
    expect(row.data.admins).toEqual({});
    expect(row.data.seq).toBe(1);
    expect(row.data.host_seen).toBe(1000);
    expect(row.data.host_expires_at).toBe(1000 + COOKIE_MAX_AGE);
    expect(row.data.host_session).toBe(body.hostSession);
  });

  it("encodes unicode room names in joinUrl", async () => {
    const env = makeEnv();
    const { body } = await claim(env, "ปาร์ตี้");
    expect(body.joinUrl).toBe(`${PUBLIC}/r/${encodeURIComponent("ปาร์ตี้")}`);
  });

  it("rate-limits wrong passwords and rejects an active host without force", async () => {
    const env = makeEnv();
    await claim(env);
    for (let i = 0; i < 5; i++) {
      const wrong = await claimHost(req(env), { room: "Party", password: "nope" });
      expect(wrong).toEqual({ status: 403, body: { error: "รหัสห้องไม่ถูกต้อง" } });
    }
    expect(await env.store.countRateHits("pw|Party", 0)).toBe(5);
    expect(await claimHost(req(env), { room: "Party", password: "pw" })).toEqual({
      status: 429,
      body: { error: "ลองอีกครั้งในอีกสักครู่" },
    });

    // A fresh room still enforces the active-host conflict.
    const other = makeEnv();
    const otherFirst = await claim(other);
    expect(await claimHost(req(other), { room: "Party", password: "pw" })).toEqual({
      status: 409,
      body: { error: "ห้องนี้มีจอใหญ่อยู่แล้ว" },
    });
    expect((await other.store.getRoom("Party"))!.data.host_session).toBe(otherFirst.body.hostSession);
  });

  it("force takes over with a new session, revokes admins and bumps seq", async () => {
    const env = makeEnv();
    const first = await claim(env);
    const login = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
    expect(login.status).toBe(200);
    const before = (await env.store.getRoom("Party"))!;
    expect(Object.keys(before.data.admins)).toHaveLength(1);

    const res = await claimHost(req(env), { room: "Party", password: "pw", force: true });
    const body = res.body as { hostSession: string; created: boolean; cmdSeq: number };
    expect(res.status).toBe(200);
    expect(body.created).toBe(false);
    expect(body.hostSession).not.toBe(first.body.hostSession);
    const raw = parseCookie(pairOf(res.cookies), cookieName("Party", HOST_COOKIE));
    expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(raw).not.toBe(parseCookie(first.cookie, cookieName("Party", HOST_COOKIE)));
    const after = (await env.store.getRoom("Party"))!;
    expect(after.data.admins).toEqual({});
    expect(after.data.host_token_hash).toBe(hashToken(raw));
    expect(after.data.seq).toBe(before.data.seq + 1);
  });

  it("allows takeover without force when host presence is stale over 45s", async () => {
    const env = makeEnv();
    await claim(env);
    env.advance(46);
    const res = await claimHost(req(env), { room: "Party", password: "pw" });
    expect(res.status).toBe(200);
    expect((res.body as { created: boolean }).created).toBe(false);
  });

  it("replaces a closed room with a fresh one using the new password", async () => {
    const env = makeEnv();
    const store = createMemoryStore([
      makeRoom("Party", { closed: "admin", closed_at: 900, queue: [{ id: "old" } as never] }),
    ]);
    const local = makeEnv({ store });
    local.setNow(1000);
    const res = await claimHost(req(local), { room: "Party", password: "newpw" });
    const body = res.body as { created: boolean; cmdSeq: number };
    expect(res.status).toBe(200);
    expect(body.created).toBe(true);
    expect(body.cmdSeq).toBe(0);
    const row = (await store.getRoom("Party"))!;
    expect(row.data.closed).toBeNull();
    expect(row.data.queue).toEqual([]);
    expect(row.data.closed_at).toBeNull();
    // Old password no longer works; new password does.
    const other = await claimHost(req(local), { room: "Party", password: "pw" });
    expect(other.status).toBe(403);
  });
});

describe("admin operations", () => {
  it("rejects wrong passwords with a rate hit and logs in with the admin cookie", async () => {
    const env = makeEnv();
    await claim(env);
    const wrong = await adminLogin(req(env), "Party", { room: "Party", password: "bad" });
    expect(wrong).toEqual({ status: 403, body: { error: "รหัสห้องไม่ถูกต้อง" } });
    expect(await env.store.countRateHits("pw|Party", 0)).toBe(1);

    const ok = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });
    const cookie = pairOf(ok.cookies);
    expect(ok.cookies![0]).toBe(authCookie(cookieName("Party", ADMIN_COOKIE), parseCookie(cookie, cookieName("Party", ADMIN_COOKIE))));
    const raw = parseCookie(cookie, cookieName("Party", ADMIN_COOKIE));
    expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = (await env.store.getRoom("Party"))!;
    expect(row.data.admins[hashToken(raw)]).toBe(1000);

    for (let i = 0; i < 4; i++) await adminLogin(req(env), "Party", { room: "Party", password: "bad" });
    expect(await adminLogin(req(env), "Party", { room: "Party", password: "pw" })).toEqual({
      status: 429,
      body: { error: "ลองอีกครั้งในอีกสักครู่" },
    });
  });

  it("caps concurrent failed logins at the rate limit", async () => {
    const env = makeEnv();
    await claim(env);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => adminLogin(req(env), "Party", { room: "Party", password: "bad" })),
    );
    expect(results.filter((r) => r.status === 403)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(3);
    expect(await env.store.countRateHits("pw|Party", 0)).toBe(5);
  });

  it("prunes expired admins, guest sessions and stale presence while polling", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    const stale = 1000 - GUEST_STALE - 1;
    const oldAdmin = 1000 - COOKIE_MAX_AGE - 1;
    const row = (await env.store.getRoom("Party"))!;
    row.data.admins = { old: oldAdmin, fresh: 1000 };
    row.data.guest_sessions = {
      expired: { id: "g1", nickname: "Old", expires_at: 999 },
      valid: { id: "g2", nickname: "New", expires_at: 5000 },
    };
    row.data.seen = { g1: stale, g2: 1000 };
    expect(await env.store.updateRoom("Party", row.version, row.data)).toBe(true);
    const before = (await env.store.getRoom("Party"))!;

    const res = await getRoomState(req(env, { cookie: h.hostCookie }), "Party", h.hostSession);
    expect(res.status).toBe(200);
    const after = (await env.store.getRoom("Party"))!;
    expect(after.version).toBe(before.version + 1);
    expect(after.data.admins).toEqual({ fresh: 1000 });
    expect(Object.keys(after.data.guest_sessions)).toEqual(["valid"]);
    expect(after.data.seen).toEqual({ g2: 1000 });
    expect(after.data.seq).toBe(before.data.seq);
  });

  it("revokes the previous admin token when logged in with its cookie", async () => {
    const env = makeEnv();
    await claim(env);
    const first = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
    const firstCookie = pairOf(first.cookies);
    const firstRaw = parseCookie(firstCookie, cookieName("Party", ADMIN_COOKIE));
    const second = await adminLogin(req(env, { cookie: firstCookie }), "Party", {
      room: "Party",
      password: "pw",
    });
    const secondRaw = parseCookie(pairOf(second.cookies), cookieName("Party", ADMIN_COOKIE));
    const admins = (await env.store.getRoom("Party"))!.data.admins;
    expect(admins[hashToken(firstRaw)]).toBeUndefined();
    expect(admins[hashToken(secondRaw)]).toBe(1000);
  });

  it("checks admin cookies and handles missing or closed rooms", async () => {
    const env = makeEnv();
    await claim(env);
    const login = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
    const cookie = pairOf(login.cookies);
    expect(await adminCheck(req(env, { cookie }), "Party")).toEqual({ status: 200, body: { ok: true } });
    expect(await adminCheck(req(env), "Party")).toEqual({
      status: 401,
      body: { error: "โทเคนผู้ดูแลไม่ถูกต้อง" },
    });
    expect(await adminCheck(req(env), "Missing")).toEqual({
      status: 401,
      body: { error: "โทเคนผู้ดูแลไม่ถูกต้อง" },
    });
  });

  it("throws RoomClosed for admin login/check on a closed room", async () => {
    const store = createMemoryStore([makeRoom("Closed", { closed: "admin", closed_at: 900 })]);
    const env = makeEnv({ store });
    await expect(adminLogin(req(env), "Closed", { room: "Closed", password: "x" })).rejects.toBeInstanceOf(
      RoomClosedError,
    );
    await expect(adminCheck(req(env), "Closed")).rejects.toBeInstanceOf(RoomClosedError);
  });

  it("logout removes only that admin key, always clears the cookie, tolerates missing rooms", async () => {
    const env = makeEnv();
    await claim(env);
    const a = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
    const b = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
    const aCookie = pairOf(a.cookies);
    const bCookie = pairOf(b.cookies);
    const aRaw = parseCookie(aCookie, cookieName("Party", ADMIN_COOKIE));
    const bRaw = parseCookie(bCookie, cookieName("Party", ADMIN_COOKIE));

    const out = await adminLogout(req(env, { cookie: aCookie }), "Party");
    expect(out.status).toBe(200);
    expect(out.body).toBe("ok");
    expect(out.cookies).toEqual([authCookie(cookieName("Party", ADMIN_COOKIE), "", 0)]);
    const admins = (await env.store.getRoom("Party"))!.data.admins;
    expect(admins[hashToken(aRaw)]).toBeUndefined();
    expect(admins[hashToken(bRaw)]).toBe(1000);

    const missing = await adminLogout(req(env), "Missing");
    expect(missing).toEqual({
      status: 200,
      body: "ok",
      cookies: [authCookie(cookieName("Missing", ADMIN_COOKIE), "", 0)],
    });
    await expect(adminLogout(req(env), "bad/name")).rejects.toBeInstanceOf(RoomNotFoundError);
  });
});

describe("guest join, rename and leave", () => {
  it("only lets the host view an invite and returns a stable pin and QR", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    expect(await hostInvite(req(env), h.key, h.hostSession)).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });
    expect(await hostInvite(req(env, { cookie: authCookie(cookieName(h.key, ADMIN_COOKIE), "x".repeat(43), 0) }), h.key, h.hostSession)).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });

    const invite = await inviteFor(env, h);
    expect(invite.pin).toMatch(/^[0-9]{6}$/);
    const svg = Buffer.from(invite.qr, "base64").toString("utf8");
    expect(svg.startsWith("<svg")).toBe(true);
    const row = (await env.store.getRoom(h.key))!;
    expect(decryptInvite(row.data.guest_invite, SECRET)).toBe(invite.pin);
    expect(invite.qr).toBe(Buffer.from(await qrSvg(`${PUBLIC}/r/Party#invite=${row.data.guest_invite}`), "utf8").toString("base64"));

    const withOrigin = await hostInvite(req(env, { cookie: h.hostCookie, origin: "https://stage.example" }), h.key, h.hostSession);
    const body = withOrigin.body as { pin: string; qr: string };
    expect(body.pin).toBe(invite.pin);
    expect(body.qr).toBe(
      Buffer.from(await qrSvg(`https://stage.example/r/Party#invite=${row.data.guest_invite}`), "utf8").toString("base64"),
    );
    expect((await env.store.getRoom(h.key))!.data.guest_invite).toBe(row.data.guest_invite);
  });

  it("joins by PIN, stores only token hashes, and rejects invalid invites", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    const { pin } = await inviteFor(env, h);
    const before = (await env.store.getRoom(h.key))!;

    // nickname validation happens before invite checks
    await expect(joinGuest(req(env), "Party", { room: "Party", pin })).rejects.toThrow("ใส่ชื่อเล่น 1–24 ตัวอักษร");
    for (const nickname of ["", "   ", "a".repeat(25), 123]) {
      await expect(joinGuest(req(env), "Party", { room: "Party", pin, nickname })).rejects.toBeInstanceOf(
        BadRequestError,
      );
    }
    expect(await env.store.getRoom(h.key)).toEqual(before);

    for (const invite of ["bogus", "\u0e01\u0e02", "x".repeat(43)]) {
      expect(await joinGuest(req(env), "Party", { room: "Party", nickname: "Alice", invite })).toEqual({
        status: 403,
        body: { error: "คำเชิญไม่ถูกต้องหรือหมดอายุแล้ว", code: "invalid_invite" },
      });
    }

    const joined = await join(env, "Party", pin, "Alice");
    expect(joined.res.status).toBe(200);
    expect(joined.res.body).toEqual({ nickname: "Alice" });
    const token = parseCookie(joined.cookie, cookieName("Party", GUEST_COOKIE));
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(joined.res.cookies![0]).toBe(authCookie(cookieName("Party", GUEST_COOKIE), token));

    const after = (await env.store.getRoom("Party"))!;
    const key = hashToken(token);
    const guest = after.data.guest_sessions[key];
    expect(guest).toEqual({
      id: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/),
      nickname: "Alice",
      expires_at: 1000 + COOKIE_MAX_AGE,
    });
    expect(after.data.guest_sessions[token]).toBeUndefined();
    expect(JSON.stringify(after.data)).not.toContain(token);
    expect(after.data.seen[guest.id]).toBe(1000);
    expect(after.data.seq).toBe(before.data.seq + 1);

    // Existing guest re-join returns the nickname without a new cookie.
    const again = await joinGuest(req(env, { cookie: joined.cookie }), "Party", { room: "Party", nickname: "Bob", pin: "000000" });
    expect(again).toEqual({ status: 200, body: { nickname: "Alice" } });
    expect((await env.store.getRoom("Party"))!.data.seq).toBe(after.data.seq);

    // Joining by the stored invite ciphertext works.
    const invite = after.data.guest_invite;
    const byInvite = await joinGuest(req(env), "Party", { room: "Party", nickname: "Carol", invite });
    expect(byInvite.status).toBe(200);
    expect(byInvite.body).toEqual({ nickname: "Carol" });
  });

  it("rate-limits wrong PIN attempts", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    const { pin } = await inviteFor(env, h);
    const wrongPin = pin === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      expect(await joinGuest(req(env), "Party", { room: "Party", nickname: "A", pin: wrongPin })).toEqual({
        status: 403,
        body: { error: "รหัสเข้าห้องไม่ถูกต้อง" },
      });
      // Even malformed pins count as failures
    }
    expect(await joinGuest(req(env), "Party", { room: "Party", nickname: "A", pin })).toEqual({
      status: 429,
      body: { error: "ลองอีกครั้งในอีกสักครู่" },
    });
    // Non-6-digit pins also fail.
    const env2 = makeEnv();
    const h2 = await withHost(env2);
    const inv2 = await inviteFor(env2, h2);
    expect(await joinGuest(req(env2), "Party", { room: "Party", nickname: "A", pin: "12345" })).toEqual({
      status: 403,
      body: { error: "รหัสเข้าห้องไม่ถูกต้อง" },
    });
    expect(await joinGuest(req(env2), "Party", { room: "Party", nickname: "A", pin: inv2.pin })).toMatchObject({
      status: 200,
    });
  });

  it("throws for missing or closed rooms when joining", async () => {
    const env = makeEnv();
    await expect(joinGuest(req(env), "Missing", { room: "Missing", nickname: "A", pin: "123456" })).rejects.toBeInstanceOf(
      RoomNotFoundError,
    );
    const store = createMemoryStore([makeRoom("Closed", { closed: "admin", closed_at: 900 })]);
    const local = makeEnv({ store });
    await expect(joinGuest(req(local), "Closed", { room: "Closed", nickname: "A", pin: "123456" })).rejects.toBeInstanceOf(
      RoomClosedError,
    );
  });

  it("rejects invites when the room has no active invite and requires a valid nickname", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    expect(await joinGuest(req(env), "Party", { room: "Party", nickname: "A", invite: "x" })).toEqual({
      status: 403,
      body: { error: "คำเชิญไม่ถูกต้องหรือหมดอายุแล้ว", code: "invalid_invite" },
    });
    expect(await joinGuest(req(env), "Party", { room: "Party", nickname: "A", pin: "123456" })).toEqual({
      status: 403,
      body: { error: "รหัสเข้าห้องไม่ถูกต้อง" },
    });
    expect(await env.store.countRateHits(`join|${hashToken(h.key)}`, 0)).toBe(1);
    expect(guestNickname({ nickname: "  Alice  " })).toBe("Alice");
  });

  it("renames the guest and their queue/now items only", async () => {
    const env = makeEnv({ start: 1000 });
    const h = await withHost(env);
    const { pin } = await inviteFor(env, h);
    const alice = await join(env, "Party", pin, "Alice");
    const token = parseCookie(alice.cookie, cookieName("Party", GUEST_COOKIE));
    const id = (await env.store.getRoom("Party"))!.data.guest_sessions[hashToken(token)].id;
    const row = (await env.store.getRoom("Party"))!;
    row.data.queue = [
      { ...makeItemStub("a", id, "Alice") },
      { ...makeItemStub("b", "other", "Other") },
    ];
    row.data.now = makeItemStub("n", id, "Alice");
    await env.store.updateRoom("Party", row.version, row.data);

    const res = await renameGuest(req(env, { cookie: alice.cookie }), "Party", { nickname: "  Bob  " });
    expect(res).toEqual({ status: 200, body: { nickname: "Bob" } });
    const after = (await env.store.getRoom("Party"))!;
    expect(after.data.guest_sessions[hashToken(token)].nickname).toBe("Bob");
    expect(after.data.queue.map((i) => i.nickname)).toEqual(["Bob", "Other"]);
    expect(after.data.now!.nickname).toBe("Bob");
    expect(after.data.seq).toBe(row.data.seq + 1);

    await expect(renameGuest(req(env), "Party", { nickname: "X" })).rejects.toBeInstanceOf(GuestJoinRequiredError);
    await expect(renameGuest(req(env, { cookie: alice.cookie }), "Party", { nickname: "" })).rejects.toBeInstanceOf(
      BadRequestError,
    );
  });

  it("throws RoomClosed on rename of a closed room", async () => {
    const env = makeEnv();
    await expect(renameGuest(req(env), "Closed", { nickname: "X" })).rejects.toBeInstanceOf(RoomNotFoundError);
    const store = createMemoryStore([makeRoom("Closed", { closed: "admin", closed_at: 900 })]);
    const local = makeEnv({ store });
    await expect(renameGuest(req(local), "Closed", { nickname: "X" })).rejects.toBeInstanceOf(RoomClosedError);
  });

  it("leaves a room, clearing guest and admin state and all three cookies", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    const { pin } = await inviteFor(env, h);
    const alice = await join(env, "Party", pin, "Alice");
    const token = parseCookie(alice.cookie, cookieName("Party", GUEST_COOKIE));
    const key = hashToken(token);
    const id = (await env.store.getRoom("Party"))!.data.guest_sessions[key].id;
    const login = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
    const adminPair = pairOf(login.cookies);
    const adminRaw = parseCookie(adminPair, cookieName("Party", ADMIN_COOKIE));
    const before = (await env.store.getRoom("Party"))!;
    const cookie = `${alice.cookie}; ${adminPair}`;

    const res = await leaveGuest(req(env, { cookie }), "Party");
    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
    expect(res.cookies).toEqual([
      authCookie(cookieName("Party", GUEST_COOKIE), "", 0),
      authCookie(cookieName("Party", LEGACY_GUEST_COOKIE), "", 0),
      authCookie(cookieName("Party", ADMIN_COOKIE), "", 0),
    ]);
    const after = (await env.store.getRoom("Party"))!;
    expect(after.data.guest_sessions).toEqual({});
    expect(after.data.seen[id]).toBeUndefined();
    expect(after.data.admins[hashToken(adminRaw)]).toBeUndefined();
    expect(after.data.seq).toBe(before.data.seq + 1);
  });

  it("accepts a legacy guest cookie while flagged, and tolerates missing rooms", async () => {
    const key = "Party";
    const legacyRaw = "l".repeat(43);
    const legacyKey = hashToken(legacyRaw);
    const guest = { id: legacyKey, nickname: "Old", expires_at: 5000, legacy_cookie: true };
    const store = createMemoryStore([
      makeRoom(key, { guest_sessions: { [legacyKey]: guest }, seen: { [legacyKey]: 1000 } }),
    ]);
    const env = makeEnv({ store });
    const cookie = `${cookieName(key, LEGACY_GUEST_COOKIE)}=${legacyRaw}`;
    const res = await leaveGuest(req(env, { cookie }), key);
    expect(res.status).toBe(200);
    const after = (await store.getRoom(key))!;
    expect(after.data.guest_sessions).toEqual({});
    expect(after.data.seen).toEqual({});

    expect(await leaveGuest(req(env), "Missing")).toEqual({
      status: 200,
      body: "ok",
      cookies: [
        authCookie(cookieName("Missing", GUEST_COOKIE), "", 0),
        authCookie(cookieName("Missing", LEGACY_GUEST_COOKIE), "", 0),
        authCookie(cookieName("Missing", ADMIN_COOKIE), "", 0),
      ],
    });
    await expect(leaveGuest(req(env), "a/b")).rejects.toBeInstanceOf(RoomNotFoundError);
    // Leave without matching cookies still clears cookies and does not bump.
    const untouched = await leaveGuest(req(env), "Party");
    expect(untouched.status).toBe(200);
    expect((await store.getRoom("Party"))!.data.seq).toBe(after.data.seq);
  });
});

describe("getRoomState", () => {
  it("rejects missing rooms, closed rooms and callers without credentials", async () => {
    const env = makeEnv();
    await expect(getRoomState(req(env), "Missing", null)).rejects.toBeInstanceOf(RoomNotFoundError);
    const store = createMemoryStore([makeRoom("Closed", { closed: "timeout", closed_at: 900 })]);
    const closedEnv = makeEnv({ store });
    await expect(getRoomState(req(closedEnv), "Closed", null)).rejects.toBeInstanceOf(RoomClosedError);
    await expect(getRoomState(req(closedEnv), "Closed", null)).rejects.toMatchObject({ reason: "timeout" });

    const h = await withHost(env);
    await expect(getRoomState(req(env), h.key, null)).rejects.toBeInstanceOf(GuestJoinRequiredError);

    // hostSession is validated before credentials
    expect(await getRoomState(req(env), "Party", "wrong-session")).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });
  });

  it("serves a guest state and refreshes presence only when stale past 10s", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    const { pin } = await inviteFor(env, h);
    const alice = await join(env, "Party", pin, "Alice");
    const first = await getRoomState(req(env, { cookie: alice.cookie }), "Party", null);
    expect(first.status).toBe(200);
    const body = first.body as Record<string, unknown>;
    expect(body).toMatchObject({
      room: "Party",
      closed: null,
      guests: 1,
      nickname: "Alice",
      mine: 0,
      accepting: true,
      songLimit: 0,
      fullscreen: false,
      admin: false,
    });
    expect(body).not.toHaveProperty("password");
    const versionAfterJoin = (await env.store.getRoom("Party"))!.version;
    expect(first.cookies).toBeUndefined();

    env.advance(10);
    const same = await getRoomState(req(env, { cookie: alice.cookie }), "Party", null);
    expect(same.status).toBe(200);
    expect((await env.store.getRoom("Party"))!.version).toBe(versionAfterJoin);

    env.advance(1);
    await getRoomState(req(env, { cookie: alice.cookie }), "Party", null);
    const refreshed = (await env.store.getRoom("Party"))!;
    expect(refreshed.version).toBe(versionAfterJoin + 1);
    expect(Object.values(refreshed.data.seen)).toEqual([1011]);
  });

  it("migrates legacy guest cookies and clears the legacy flag once the new cookie arrives", async () => {
    const key = "Party";
    const legacyRaw = "l".repeat(43);
    const legacyKey = hashToken(legacyRaw);
    const store = createMemoryStore([
      makeRoom(key, {
        guest_sessions: {
          [legacyKey]: { id: "g1", nickname: "Old", expires_at: 1100, legacy_cookie: true },
        },
        seen: { g1: 1000 },
      }),
    ]);
    const env = makeEnv({ store });
    const legacyHeader = `${cookieName(key, LEGACY_GUEST_COOKIE)}=${legacyRaw}`;
    const first = await getRoomState(req(env, { cookie: legacyHeader }), key, null);
    expect(first.status).toBe(200);
    expect(first.cookies).toEqual([
      authCookie(cookieName(key, GUEST_COOKIE), legacyRaw, 100),
      authCookie(cookieName(key, LEGACY_GUEST_COOKIE), "", 0),
    ]);
    expect((await store.getRoom(key))!.data.guest_sessions[legacyKey].legacy_cookie).toBe(true);

    const newHeader = `${cookieName(key, GUEST_COOKIE)}=${legacyRaw}`;
    const second = await getRoomState(req(env, { cookie: newHeader }), key, null);
    expect(second.status).toBe(200);
    expect(second.cookies).toBeUndefined();
    const after = (await store.getRoom(key))!;
    expect(after.data.guest_sessions[legacyKey].legacy_cookie).toBeUndefined();

    // Subsequent polls no longer write.
    const third = await getRoomState(req(env, { cookie: newHeader }), key, null);
    expect(third.status).toBe(200);
    expect((await store.getRoom(key))!.version).toBe(after.version);
  });

  it("allows admin and host readers and refreshes host presence when stale", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    const login = await adminLogin(req(env), "Party", { room: "Party", password: "pw" });
    const adminCookie = pairOf(login.cookies);

    const adminState = await getRoomState(req(env, { cookie: adminCookie }), "Party", null);
    expect(adminState.status).toBe(200);
    expect(adminState.body).toMatchObject({ room: "Party", admin: true, nickname: "" });

    // Host cookie + valid hostSession is accepted and refreshes stale host_seen.
    const row = (await env.store.getRoom("Party"))!;
    row.data.host_seen = 900;
    await env.store.updateRoom("Party", row.version, row.data);
    const hostState = await getRoomState(req(env, { cookie: h.hostCookie }), "Party", h.hostSession);
    expect(hostState.status).toBe(200);
    expect(hostState.body).toMatchObject({ room: "Party", admin: false, nickname: "" });
    expect((await env.store.getRoom("Party"))!.data.host_seen).toBe(1000);

    // Host cookie without hostSession in the query is still accepted.
    const plain = await getRoomState(req(env, { cookie: h.hostCookie }), "Party", null);
    expect(plain.status).toBe(200);

    // Wrong hostSession is rejected even for admins.
    expect(await getRoomState(req(env, { cookie: adminCookie }), "Party", "wrong")).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });

    // Expired guest cookie is not a guest.
    const { pin } = await inviteFor(env, h);
    const alice = await join(env, "Party", pin, "Alice");
    env.advance(COOKIE_MAX_AGE);
    await expect(getRoomState(req(env, { cookie: alice.cookie }), "Party", null)).rejects.toBeInstanceOf(
      GuestJoinRequiredError,
    );
  });
});

describe("hostCheck", () => {
  it("returns the host session state and updates host_seen", async () => {
    const env = makeEnv();
    const h = await withHost(env);
    const row = (await env.store.getRoom("Party"))!;
    row.data.host_seen = 900;
    await env.store.updateRoom("Party", row.version, row.data);
    const res = await hostCheck(req(env, { cookie: h.hostCookie }), "Party", h.hostSession);
    expect(res).toEqual({
      status: 200,
      body: { ok: true, cmdSeq: 0, hostSession: h.hostSession },
    });
    expect((await env.store.getRoom("Party"))!.data.host_seen).toBe(1000);

    expect(await hostCheck(req(env, { cookie: h.hostCookie }), "Party", "wrong")).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });
    expect(await hostCheck(req(env), "Party", h.hostSession)).toEqual({
      status: 401,
      body: { error: "ไม่ใช่จอใหญ่ของห้องนี้" },
    });
    // No hostSession query value means the host cookie alone is enough.
    expect((await hostCheck(req(env, { cookie: h.hostCookie }), "Party", null)).status).toBe(200);
    await expect(hostCheck(req(env), "Missing", null)).rejects.toBeInstanceOf(RoomNotFoundError);
  });

  it("throws RoomClosed for a closed room", async () => {
    const store = createMemoryStore([makeRoom("Closed", { closed: "admin", closed_at: 900 })]);
    const env = makeEnv({ store });
    await expect(hostCheck(req(env), "Closed", null)).rejects.toBeInstanceOf(RoomClosedError);
    await expect(hostInvite(req(env), "Closed", null)).rejects.toBeInstanceOf(RoomClosedError);
  });
});

describe("searchSongs", () => {
  it("requires a guest and filters age-restricted results while caching metadata", async () => {
    const results = [
      { videoId: "dQw4w9WgXcQ", title: "Allowed", author: "A", duration: 100, thumb: "t1", art: "a1", album: "" },
      { videoId: "aaaaaaaaaaa", title: "Blocked", author: "B", duration: 100, thumb: "t2", art: "a2", album: "" },
    ];
    const stored: Record<string, unknown> = {};
    const queries: string[] = [];
    const env = makeEnv({
      youtube: {
        search: async (term) => {
          queries.push(term);
          return results;
        },
        videoAgeRatings: async (ids, o): Promise<Record<string, boolean | null>> => {
          if (ids.length === 0) return {};
          expect(ids).toEqual(["dQw4w9WgXcQ", "aaaaaaaaaaa"]);
          expect(o).toEqual({ watchWait: 1.2, reservedSlots: 2 });
          return { dQw4w9WgXcQ: false, aaaaaaaaaaa: true };
        },
        storeMeta: (id, info) => {
          stored[id] = info;
        },
      },
    });
    const h = await withHost(env);
    await expect(searchSongs(req(env), "Party", "lofi")).rejects.toBeInstanceOf(GuestJoinRequiredError);

    const { pin } = await inviteFor(env, h);
    const alice = await join(env, "Party", pin, "Alice");
    const res = await searchSongs(req(env, { cookie: alice.cookie }), "Party", `  lofi${"x".repeat(300)}  `);
    expect(res.status).toBe(200);
    expect(queries).toEqual([`lofi${"x".repeat(196)}`]);
    expect((res.body as { results: unknown[] }).results).toEqual([results[0]]);
    expect(stored).toEqual({ dQw4w9WgXcQ: results[0] });

    // Empty query skips the search call.
    const empty = await searchSongs(req(env, { cookie: alice.cookie }), "Party", "   ");
    expect(empty).toEqual({ status: 200, body: { results: [] } });
    expect(queries).toHaveLength(1);

    // Missing and closed rooms.
    await expect(searchSongs(req(env), "Missing", "x")).rejects.toBeInstanceOf(RoomNotFoundError);
    const closedStore = createMemoryStore([makeRoom("Closed", { closed: "admin", closed_at: 900 })]);
    const closedEnv = makeEnv({ store: closedStore });
    await expect(searchSongs(req(closedEnv), "Closed", "x")).rejects.toBeInstanceOf(RoomClosedError);
  });
});

function makeItemStub(id: string, by: string, nickname: string): Room["queue"][number] {
  return {
    id,
    videoId: "dQw4w9WgXcQ",
    title: "Song",
    author: "Artist",
    thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    art: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    duration: 100,
    by,
    nickname,
    at: 1000,
  };
}

