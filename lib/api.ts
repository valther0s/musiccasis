import { qrSvg } from "./qr";
import {
  BadRequestError,
  BusyError,
  GuestJoinRequiredError,
  RoomClosedError,
  RoomNotFoundError,
  StaffRequiredError,
  ApiError,
} from "./errors";
import { isSameOrigin, jsonResponse, readJsonBody } from "./http";
import {
  addSong,
  adminCheck,
  adminLogin,
  adminLogout,
  claimHost,
  clearQueue,
  closeRoomAsStaff,
  getRoomState,
  hostCheck,
  hostInvite,
  joinGuest,
  leaveGuest,
  moveSong,
  removeSong,
  renameGuest,
  roomKey,
  searchSongs,
  sendCmd,
  setAccepting,
  setSongLimit,
  skipSong,
  updatePlayback,
  type Deps,
  type ReqCtx,
} from "./rooms";
import type { ApiResult } from "./types";

export interface ApiApp {
  deps: Deps;
  publicUrlOverride?: string;
  sweep?: () => Promise<void>;
  /** Lets the route keep cleanup alive after the response (e.g. Next `after`). */
  schedule?: (task: () => Promise<void>) => void;
}

function publicOrigin(request: Request, app: ApiApp): string {
  return app.publicUrlOverride || new URL(request.url).origin;
}

function reqCtx(request: Request, app: ApiApp, publicUrl: string): ReqCtx {
  return {
    deps: app.deps,
    cookieHeader: request.headers.get("cookie"),
    originHeader: request.headers.get("origin"),
    publicUrl,
  };
}

async function runSweep(sweep: () => Promise<void>): Promise<void> {
  try {
    await sweep();
  } catch (err) {
    console.error("watermusic sweep failed", err);
  }
}

function scheduleSweep(app: ApiApp): void {
  if (!app.sweep) return;
  const sweep = app.sweep;
  const task = () => runSweep(sweep);
  if (app.schedule) app.schedule(task);
  else void task();
}

function errorResponse(err: unknown): Response {
  if (err instanceof ApiError) return jsonResponse(err.status, err.body);
  if (err instanceof BadRequestError) return jsonResponse(400, { error: err.message });
  if (err instanceof RoomClosedError) {
    return jsonResponse(410, { error: "ห้องนี้ถูกปิดแล้ว", reason: err.reason });
  }
  if (err instanceof GuestJoinRequiredError) {
    return jsonResponse(401, { error: "กรุณาเข้าห้องก่อน", code: "join_required" });
  }
  if (err instanceof StaffRequiredError) {
    return jsonResponse(403, { error: "เฉพาะจอใหญ่หรือผู้ดูแลเท่านั้น", code: "staff_required" });
  }
  if (err instanceof RoomNotFoundError) {
    return jsonResponse(404, { error: "ไม่พบห้องชื่อนี้", code: "room_missing" });
  }
  if (err instanceof BusyError) return jsonResponse(503, { error: "ลองอีกครั้งในอีกสักครู่" });
  console.error("watermusic request failed", err);
  return jsonResponse(500, { error: "เกิดข้อผิดพลาด" });
}

function resultResponse(result: ApiResult): Response {
  return jsonResponse(result.status, result.body, result.cookies);
}

function notFound(): Response {
  return jsonResponse(404, { error: "not found" });
}

async function dispatchGet(request: Request, segments: string[], app: ApiApp): Promise<Response> {
  const publicUrl = publicOrigin(request, app);
  const path = segments.join("/");
  const url = new URL(request.url);
  const query = url.searchParams;

  if (path === "health") return jsonResponse(200, { ok: true });

  if (path === "qr.svg") {
    const data = (query.get("data") ?? "").trim().slice(0, 600) || publicUrl;
    const svg = await qrSvg(data);
    return new Response(svg, {
      status: 200,
      headers: { "content-type": "image/svg+xml", "cache-control": "no-store" },
    });
  }

  const ctx = reqCtx(request, app, publicUrl);
  if (path === "search") {
    return resultResponse(await searchSongs(ctx, roomKey(query.get("room")), query.get("q") ?? ""));
  }
  if (path === "room") {
    return resultResponse(await getRoomState(ctx, roomKey(query.get("room")), query.get("hostSession")));
  }
  if (path === "admin/check") {
    return resultResponse(await adminCheck(ctx, roomKey(query.get("room"))));
  }
  if (path === "host/check") {
    return resultResponse(await hostCheck(ctx, roomKey(query.get("room")), query.get("hostSession")));
  }
  return notFound();
}

async function dispatchPost(request: Request, segments: string[], app: ApiApp): Promise<Response> {
  const publicUrl = publicOrigin(request, app);
  if (!isSameOrigin(request, new URL(publicUrl).origin)) {
    throw new ApiError(403, { error: "ไม่อนุญาตคำขอจากเว็บไซต์อื่น" });
  }
  const body = await readJsonBody(request);
  const path = segments.join("/");
  const ctx = reqCtx(request, app, publicUrl);
  const key = roomKey(body.room);

  switch (path) {
    case "guest/join":
      return resultResponse(await joinGuest(ctx, key, body));
    case "guest/nickname":
      return resultResponse(await renameGuest(ctx, key, body));
    case "guest/leave":
      return resultResponse(await leaveGuest(ctx, key));
    case "add":
      return resultResponse(await addSong(ctx, key, body));
    case "remove":
      return resultResponse(await removeSong(ctx, key, body));
    case "skip":
      return resultResponse(await skipSong(ctx, key, body));
    case "host/claim":
      return resultResponse(await claimHost(ctx, body));
    case "admin/login":
      return resultResponse(await adminLogin(ctx, key, body));
    case "host/invite":
      return resultResponse(
        await hostInvite(ctx, key, typeof body.hostSession === "string" ? body.hostSession : ""),
      );
    case "host/move":
      return resultResponse(await moveSong(ctx, key, body));
    case "host/clear":
      return resultResponse(await clearQueue(ctx, key, body));
    case "host/pos":
      return resultResponse(await updatePlayback(ctx, key, body));
    case "host/accepting":
      return resultResponse(await setAccepting(ctx, key, body));
    case "host/song-limit":
      return resultResponse(await setSongLimit(ctx, key, body));
    case "host/cmd":
      return resultResponse(await sendCmd(ctx, key, body));
    case "admin/logout":
      return resultResponse(await adminLogout(ctx, key));
    case "admin/close":
      return resultResponse(await closeRoomAsStaff(ctx, key, body));
    default:
      return notFound();
  }
}

export async function handleGet(request: Request, segments: string[], app: ApiApp): Promise<Response> {
  try {
    return await dispatchGet(request, segments, app);
  } catch (err) {
    return errorResponse(err);
  } finally {
    scheduleSweep(app);
  }
}

export async function handlePost(request: Request, segments: string[], app: ApiApp): Promise<Response> {
  try {
    return await dispatchPost(request, segments, app);
  } catch (err) {
    return errorResponse(err);
  } finally {
    scheduleSweep(app);
  }
}
