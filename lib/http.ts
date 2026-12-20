import { ApiError } from "./errors";

export const MAX_JSON_BYTES = 16 * 1024;

export function jsonResponse(status: number, body: unknown, cookies?: string[]): Response {
  const headers = new Headers();
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  for (const cookie of cookies ?? []) headers.append("set-cookie", cookie);
  return new Response(JSON.stringify(body) ?? "null", { status, headers });
}

function invalidJson(): ApiError {
  return new ApiError(400, { error: "ข้อมูลคำขอไม่ถูกต้อง" });
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type");
  if (contentType === null) throw new ApiError(415, { error: "กรุณาส่งข้อมูลแบบ JSON" });
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") throw new ApiError(415, { error: "กรุณาส่งข้อมูลแบบ JSON" });

  const chunks: Uint8Array[] = [];
  let total = 0;
  const stream = request.body;
  if (stream) {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_JSON_BYTES) {
          await reader.cancel().catch(() => {});
          throw new ApiError(413, { error: "ข้อมูลคำขอใหญ่เกินไป" });
        }
        chunks.push(value);
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw invalidJson();
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (total === 0) return {};

  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    throw invalidJson();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw invalidJson();
  return parsed as Record<string, unknown>;
}

export function isSameOrigin(request: Request, expectedOrigin: string): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  return origin === expectedOrigin;
}
