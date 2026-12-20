import { describe, expect, it, vi, afterEach } from "vitest";
import { handleGet, handlePost, type ApiApp } from "../lib/api";
import { hashPassword } from "../lib/auth";
import { qrSvg } from "../lib/qr";
import { createMemoryStore, type RoomStore } from "../lib/store";
import type { Youtube } from "../lib/types";
import { makeRoom } from "./fixtures";
import { makeEnv } from "./helpers";

const ID = "dQw4w9WgXcQ";
const ORIGIN = "https://music.example";

afterEach(() => {
  vi.restoreAllMocks();
});

type Yt = Partial<Youtube>;

function defaultYt(overrides: Yt = {}): Yt {
  return {
    videoAgeRatings: async (ids) => Object.fromEntries(ids.map((id) => [id, false])),
    cachedMeta: () => null,
    linkItem: async (id) => ({
      videoId: id,
      title: "Linked Title",
      author: "Linked Author",
      duration: 120,
      thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      art: "",
    }),
    ...overrides,
  };
}

function makeApp(
  opts: {
    store?: RoomStore;
    youtube?: Yt;
    publicUrlOverride?: string;
    sweep?: () => Promise<void>;
  } = {},
): { app: ApiApp; env: ReturnType<typeof makeEnv> } {
  const env = makeEnv({ store: opts.store, youtube: defaultYt(opts.youtube), start: 1000 });
  return { app: { deps: env.deps, publicUrlOverride: opts.publicUrlOverride, sweep: opts.sweep }, env };
}

function get(app: ApiApp, pathAndQuery: string, headers: Record<string, string> = {}): Promise<Response> {
  const segments = pathAndQuery.split("?")[0].split("/");
  return handleGet(new Request(`${ORIGIN}/wm/${pathAndQuery}`, { method: "GET", headers }), segments, app);
}

function post(
  app: ApiApp,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  raw?: string,
): Promise<Response> {
  return handlePost(
    new Request(`${ORIGIN}/wm/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
      body: raw !== undefined ? raw : JSON.stringify(body),
    }),
    path.split("/"),
    app,
  );
}

const cookiePair = (res: Response, index = 0): string => {
  const cookies = res.headers.getSetCookie();
  expect(cookies[index]).toBeTruthy();
  return cookies[index].split(";")[0];
};

async function setupParty(app: ApiApp) {
  const claim = await post(app, "host/claim", { room: "Party", password: "pw" });
  expect(claim.status).toBe(200);
  const hostCookie = cookiePair(claim);
  const claimBody = (await claim.json()) as { hostSession: string };
  const invite = await post(
    app,
    "host/invite",
    { room: "Party", hostSession: claimBody.hostSession },
    { cookie: hostCookie },
  );
  expect(invite.status).toBe(200);
  const { pin } = (await invite.json()) as { pin: string };
  const join = await post(app, "guest/join", { room: "Party", nickname: "Alice", pin });
  expect(join.status).toBe(200);
  const guestCookie = cookiePair(join);
  return { hostCookie, hostSession: claimBody.hostSession, pin, guestCookie };
}

describe("GET dispatch", () => {
  it("serves health and 404s for unknown paths including /wm/events", async () => {
    const { app } = makeApp();
    const health = await get(app, "health");
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(await health.json()).toEqual({ ok: true });

    for (const path of ["nope", "events", "health/extra"]) {
      const res = await get(app, path);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not found" });
    }
    const eventsPost = await post(app, "events", {});
    expect(eventsPost.status).toBe(404);
    expect(await eventsPost.json()).toEqual({ error: "not found" });
  });

  it("renders QR SVGs from the data query or the public URL", async () => {
    const { app } = makeApp();
    const res = await get(app, "qr.svg");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe(await qrSvg(ORIGIN));

    const custom = await get(app, "qr.svg?data=" + encodeURIComponent("https://example.com/x"));
    expect(await custom.text()).toBe(await qrSvg("https://example.com/x"));

    const sliced = await get(app, "qr.svg?data=" + encodeURIComponent("  " + "a".repeat(650) + "  "));
    expect(await sliced.text()).toBe(await qrSvg("a".repeat(600)));

    const overridden = makeApp({ publicUrlOverride: "https://override.example" });
    const def = await get(overridden.app, "qr.svg");
    expect(await def.text()).toBe(await qrSvg("https://override.example"));
  });

  it("maps missing rooms, missing guests and admin checks", async () => {
    const { app } = makeApp();
    const missing = await get(app, "room?room=Missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "ไม่พบห้องชื่อนี้", code: "room_missing" });

    const noGuest = await get(app, "room?room=Missing");
    expect(noGuest.status).toBe(404);

    const check = await get(app, "admin/check?room=Missing");
    expect(check.status).toBe(401);
    expect(await check.json()).toEqual({ error: "โทเคนผู้ดูแลไม่ถูกต้อง" });

    const hostCheck = await get(app, "host/check?room=Missing");
    expect(hostCheck.status).toBe(404);
    expect(await hostCheck.json()).toEqual({ error: "ไม่พบห้องชื่อนี้", code: "room_missing" });
  });
});

describe("full API flow", () => {
  it("claims, invites, joins, adds, polls, sends admin commands and closes", async () => {
    const { app } = makeApp();

    const claim = await post(app, "host/claim", { room: "Party", password: "pw" });
    expect(claim.status).toBe(200);
    expect(claim.headers.getSetCookie()[0]).toMatch(/^__Host-wmh_[0-9a-f]{12}=[A-Za-z0-9_-]{43};/);
    const claimBody = (await claim.json()) as Record<string, unknown>;
    expect(claimBody).toMatchObject({
      room: "Party",
      cmdSeq: 0,
      created: true,
      joinUrl: `${ORIGIN}/r/Party`,
    });
    const hostCookie = cookiePair(claim);
    const hostSession = claimBody.hostSession as string;

    const invite = await post(app, "host/invite", { room: "Party", hostSession }, { cookie: hostCookie });
    expect(invite.status).toBe(200);
    const inviteBody = (await invite.json()) as { pin: string; qr: string };
    expect(inviteBody.pin).toMatch(/^[0-9]{6}$/);
    expect(Buffer.from(inviteBody.qr, "base64").toString("utf8").startsWith("<svg")).toBe(true);

    const join = await post(app, "guest/join", { room: "Party", nickname: "Alice", pin: inviteBody.pin });
    expect(join.status).toBe(200);
    expect(join.headers.getSetCookie()[0]).toMatch(/^__Host-wmg_[0-9a-f]{12}=/);
    expect(await join.json()).toEqual({ nickname: "Alice" });
    const guestCookie = cookiePair(join);

    const add = await post(
      app,
      "add",
      { room: "Party", url: `https://youtu.be/${ID}` },
      { cookie: guestCookie },
    );
    expect(add.status).toBe(200);
    const addBody = (await add.json()) as { item: { id: string; mine: boolean }; pos: number };
    expect(addBody.pos).toBe(0);
    expect(addBody.item.mine).toBe(true);

    const poll = await get(app, "room?room=Party", { cookie: guestCookie });
    expect(poll.status).toBe(200);
    expect(poll.headers.getSetCookie()).toEqual([]);
    const state = (await poll.json()) as Record<string, unknown>;
    expect(state).toMatchObject({
      room: "Party",
      nickname: "Alice",
      guests: 1,
      mine: 0,
      admin: false,
      accepting: true,
      cmd: { action: null, seq: 0 },
      now: { id: addBody.item.id, mine: true, nickname: "Alice" },
      queue: [],
    });
    expect(state).not.toHaveProperty("password");

    const login = await post(app, "admin/login", { room: "Party", password: "pw" });
    expect(login.status).toBe(200);
    expect(login.headers.getSetCookie()[0]).toMatch(/^__Host-wma_/);
    expect(await login.json()).toEqual({ ok: true });
    const adminCookie = cookiePair(login);

    const adminCheck = await get(app, "admin/check?room=Party", { cookie: adminCookie });
    expect(adminCheck.status).toBe(200);
    expect(await adminCheck.json()).toEqual({ ok: true });

    const cmd = await post(
      app,
      "host/cmd",
      { room: "Party", role: "admin", action: "toggle" },
      { cookie: adminCookie },
    );
    expect(cmd.status).toBe(200);
    expect(await cmd.json()).toBe("ok");

    const accepting = await post(
      app,
      "host/accepting",
      { room: "Party", role: "admin", on: false },
      { cookie: adminCookie },
    );
    expect(accepting.status).toBe(200);

    const poll2 = await get(app, "room?room=Party", { cookie: guestCookie });
    expect(await poll2.json()).toMatchObject({
      accepting: false,
      cmd: { action: "toggle", seq: 1 },
      admin: false,
    });

    const hostCheck = await get(app, `host/check?room=Party&hostSession=${encodeURIComponent(hostSession)}`, {
      cookie: hostCookie,
    });
    expect(hostCheck.status).toBe(200);
    expect(await hostCheck.json()).toMatchObject({ ok: true, hostSession });

    const close = await post(app, "admin/close", { room: "Party", role: "admin" }, { cookie: adminCookie });
    expect(close.status).toBe(200);
    expect(await close.json()).toBe("ok");

    const closedPoll = await get(app, "room?room=Party", { cookie: guestCookie });
    expect(closedPoll.status).toBe(410);
    expect(await closedPoll.json()).toEqual({ error: "ห้องนี้ถูกปิดแล้ว", reason: "admin" });
  });
});

describe("POST validation and error mapping", () => {
  it("rejects cross-origin requests before body validation", async () => {
    const { app } = makeApp();
    const res = await post(app, "host/claim", null, { origin: "https://evil.example", "content-type": "text/plain" }, "{bad");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "ไม่อนุญาตคำขอจากเว็บไซต์อื่น" });

    const site = await post(app, "host/claim", {}, { "sec-fetch-site": "cross-site", origin: ORIGIN });
    expect(site.status).toBe(403);
  });

  it("validates content type, size and JSON bodies", async () => {
    const { app } = makeApp();
    const badType = await post(app, "host/claim", null, { "content-type": "text/plain" }, "{}");
    expect(badType.status).toBe(415);
    expect(await badType.json()).toEqual({ error: "กรุณาส่งข้อมูลแบบ JSON" });

    const oversized = await post(app, "host/claim", null, {}, JSON.stringify({ x: "a".repeat(17000) }));
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: "ข้อมูลคำขอใหญ่เกินไป" });

    for (const raw of ["{bad", "[]", "null", '"str"']) {
      const res = await post(app, "host/claim", null, {}, raw);
      expect(res.status, raw).toBe(400);
      expect(await res.json()).toEqual({ error: "ข้อมูลคำขอไม่ถูกต้อง" });
    }

    const charset = await post(app, "host/claim", { room: "Party", password: "pw" }, { "content-type": "application/json; charset=utf-8" });
    expect(charset.status).toBe(200);
  });

  it("maps staff_required, room_missing, join_required, BadRequest and closed errors", async () => {
    const { app } = makeApp();
    const { guestCookie, hostCookie } = await setupParty(app);

    const staff = await post(app, "host/clear", { room: "Party" }, { cookie: guestCookie });
    expect(staff.status).toBe(403);
    expect(await staff.json()).toEqual({ error: "เฉพาะจอใหญ่หรือผู้ดูแลเท่านั้น", code: "staff_required" });

    const missing = await post(app, "guest/join", { room: "Missing", nickname: "A", pin: "123456" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "ไม่พบห้องชื่อนี้", code: "room_missing" });

    const joinRequired = await get(app, "search?room=Party&q=x");
    expect(joinRequired.status).toBe(401);
    expect(await joinRequired.json()).toEqual({ error: "กรุณาเข้าห้องก่อน", code: "join_required" });

    const bad = await post(app, "host/claim", { room: "a/b", password: "x" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      error: 'ชื่อห้องใช้ได้ 1-40 ตัวอักษร ห้ามมีอักขระพัง URL เช่น / ? # % & = + : ; " < > | และห้ามเป็นจุดล้วน',
    });

    const login = await post(app, "admin/login", { room: "Party", password: "pw" });
    const adminCookie = cookiePair(login);
    expect((await post(app, "admin/close", { room: "Party", role: "admin" }, { cookie: adminCookie })).status).toBe(200);
    const closed = await get(app, "room?room=Party", { cookie: hostCookie });
    expect(closed.status).toBe(410);
    expect(await closed.json()).toEqual({ error: "ห้องนี้ถูกปิดแล้ว", reason: "admin" });
  });

  it("maps BusyError to 503 and unexpected errors to 500", async () => {
    const hash = hashPassword("pw");
    const inner = createMemoryStore([makeRoom("Party", { password: hash })]);
    const busyStore: RoomStore = { ...inner, updateRoom: async () => false };
    const busy = makeApp({ store: busyStore });
    const busyRes = await post(busy.app, "admin/login", { room: "Party", password: "pw" });
    expect(busyRes.status).toBe(503);
    expect(await busyRes.json()).toEqual({ error: "ลองอีกครั้งในอีกสักครู่" });

    const brokenStore: RoomStore = {
      ...inner,
      getRoom: async () => {
        throw new Error("store down");
      },
    };
    const broken = makeApp({ store: brokenStore });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await get(broken.app, "room?room=Party");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "เกิดข้อผิดพลาด" });
    expect(spy).toHaveBeenCalled();
  });
});

describe("sweep", () => {
  it("runs after GET and POST handling, including errors, and swallows sweep failures", async () => {
    let calls = 0;
    const { app } = makeApp({
      sweep: async () => {
        calls += 1;
      },
    });
    expect((await get(app, "health")).status).toBe(200);
    expect(calls).toBe(1);
    expect((await get(app, "unknown")).status).toBe(404);
    expect(calls).toBe(2);
    expect((await post(app, "host/claim", {}, { origin: "https://evil.example" })).status).toBe(403);
    expect(calls).toBe(3);
    expect((await post(app, "host/claim", null, {}, "{bad")).status).toBe(400);
    expect(calls).toBe(4);
    expect((await post(app, "unknown", {})).status).toBe(404);
    expect(calls).toBe(5);

    const failing = makeApp({
      sweep: async () => {
        throw new Error("sweep failed");
      },
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ok = await get(failing.app, "health");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    // Swallow silently or log; either is fine as long as the response is unaffected.
    spy.mockRestore();
  });

  it("returns without waiting for a slow sweep", async () => {
    let release!: () => void;
    const { app } = makeApp({
      sweep: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    const res = await Promise.race([
      get(app, "health"),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 100)),
    ]);
    expect(res).not.toBe("timeout");
    expect((res as Response).status).toBe(200);
    release();
  });
});
