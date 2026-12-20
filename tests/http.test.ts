import { describe, expect, it } from "vitest";
import { jsonResponse, readJsonBody, isSameOrigin } from "../lib/http";
import { ApiError } from "../lib/errors";

const jsonHeaders = { "content-type": "application/json" };

describe("jsonResponse", () => {
  it("sets status, body, content-type and no-store", async () => {
    const res = jsonResponse(401, { error: "x" });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "x" });
  });

  it("emits one set-cookie header per cookie", () => {
    const res = jsonResponse(200, { ok: true }, ["a=1; Path=/", "b=2; Path=/"]);
    expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });
});

describe("readJsonBody", () => {
  const post = (body: BodyInit | null, headers: Record<string, string> = jsonHeaders) =>
    new Request("https://music.example/wm/add", { method: "POST", headers, body });

  it("returns {} for an empty JSON body", async () => {
    expect(await readJsonBody(post(""))).toEqual({});
  });

  it("parses a JSON object", async () => {
    expect(await readJsonBody(post('{"a":1,"b":"x"}'))).toEqual({ a: 1, b: "x" });
  });

  it("rejects text/plain and missing content-type with 415", async () => {
    for (const headers of [{ "content-type": "text/plain" }, {}] as Record<string, string>[]) {
      const err = await readJsonBody(post('{"a":1}', headers)).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(415);
      expect(err.body).toEqual({ error: "กรุณาส่งข้อมูลแบบ JSON" });
    }
  });

  it("allows parameters on application/json", async () => {
    expect(await readJsonBody(post('{"a":1}', { "content-type": "application/json; charset=utf-8" }))).toEqual({ a: 1 });
  });

  it.each([["[1]"], ['"x"'], ["123"], ["null"], ["true"], ['{"a":NaN}'], ['{"a":'], ['{"a":Infinity}']])(
    "rejects invalid object body %s with 400",
    async (raw) => {
      const err = await readJsonBody(post(raw)).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(400);
      expect(err.body).toEqual({ error: "ข้อมูลคำขอไม่ถูกต้อง" });
    },
  );

  it("rejects invalid UTF-8 bytes with 400", async () => {
    const err = await readJsonBody(post(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]))).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
  });

  it("accepts exactly 16384 bytes and rejects 16385", async () => {
    const exact = '{"a":"' + "x".repeat(16384 - 8) + '"}';
    expect(new TextEncoder().encode(exact).length).toBe(16384);
    expect((await readJsonBody(post(exact))).a).toHaveLength(16384 - 8);

    const over = '{"a":"' + "x".repeat(16384 - 7) + '"}';
    expect(new TextEncoder().encode(over).length).toBe(16385);
    const err = await readJsonBody(post(over)).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(413);
    expect(err.body).toEqual({ error: "ข้อมูลคำขอใหญ่เกินไป" });
  });

  it("rejects an oversized multi-chunk stream with 413", async () => {
    const chunk = new Uint8Array(4096).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 6) return controller.close();
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const req = new Request("https://music.example/wm/add", {
      method: "POST",
      headers: jsonHeaders,
      body: stream,
      duplex: "half",
    } as RequestInit);
    const err = await readJsonBody(req).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(413);
  });
});

describe("isSameOrigin", () => {
  const req = (headers: Record<string, string>) => new Request("https://music.example/wm/add", { method: "POST", headers });
  const expected = "https://music.example";

  it("accepts absent Origin and Sec-Fetch-Site", () => {
    expect(isSameOrigin(req({}), expected)).toBe(true);
  });
  it("accepts matching Origin and same-origin/none Sec-Fetch-Site", () => {
    expect(isSameOrigin(req({ origin: expected }), expected)).toBe(true);
    expect(isSameOrigin(req({ origin: expected, "sec-fetch-site": "same-origin" }), expected)).toBe(true);
    expect(isSameOrigin(req({ origin: expected, "sec-fetch-site": "none" }), expected)).toBe(true);
  });
  it("rejects other Origin, cross-site and duplicate Origin", () => {
    expect(isSameOrigin(req({ origin: "https://evil.example" }), expected)).toBe(false);
    expect(isSameOrigin(req({ origin: expected, "sec-fetch-site": "cross-site" }), expected)).toBe(false);
    expect(isSameOrigin(req({ origin: "https://a, https://a" }), "https://a")).toBe(false);
    expect(isSameOrigin(req({ "sec-fetch-site": "same-site" }), expected)).toBe(false);
  });
});
