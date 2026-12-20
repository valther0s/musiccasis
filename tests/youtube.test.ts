import { describe, expect, it } from "vitest";
import {
  createYoutube,
  durationSecs,
  extractBalancedJson,
  extractVideoId,
  parseSearchHtml,
  parseWatchHtml,
  textOf,
  youtubeThumbnail,
} from "../lib/youtube";

const ID = "dQw4w9WgXcQ";
const ID2 = "aaaaaaaaaaa";

const searchHtml = (data: unknown) => `<html><script>var ytInitialData = ${JSON.stringify(data)};</script></html>`;

const searchFixture = searchHtml({
  contents: [
    {
      videoRenderer: {
        videoId: ID,
        title: { simpleText: "One" },
        ownerText: { runs: [{ text: "Art" }, { text: "ist" }] },
        thumbnail: {
          thumbnails: [
            { url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/default.jpg" },
            { url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" },
          ],
        },
        lengthText: { simpleText: "1:02:03" },
      },
    },
    {
      videoRenderer: {
        videoId: ID2,
        title: { runs: [{ text: "Two" }, { text: " Song" }] },
        longBylineText: { simpleText: "Long Author" },
        thumbnail: { thumbnails: [{ url: "//i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg" }] },
        lengthText: { runs: [{ text: "0:45" }] },
      },
    },
  ],
});

const playerHtml = (payload: Record<string, unknown>, extra = "") =>
  `<html><head>${extra}</head><body><script>var ytInitialPlayerResponse = ${JSON.stringify(payload)};var other = 1;</script></body></html>`;

const details = (overrides: Record<string, unknown> = {}) => ({
  videoId: ID,
  title: "Video Title",
  author: "Author Name",
  lengthSeconds: "123",
  thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/default.jpg" }, { url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" }] },
  ...overrides,
});

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

type Call = { url: string; init?: RequestInit };

describe("extractVideoId", () => {
  it.each([
    [ID, ID],
    [`https://www.youtube.com/watch?v=${ID}`, ID],
    [`https://youtu.be/${ID}?t=10`, ID],
    [`https://www.youtube.com/shorts/${ID}`, ID],
    [`https://www.youtube.com/embed/${ID}`, ID],
    [`https://www.youtube.com/live/${ID}`, ID],
    [`https://music.youtube.com/watch?v=${ID}&list=abc`, ID],
    [`https://www.youtube.com/watch?list=abc&v=${ID}`, ID],
  ])("extracts from %s", (input, expected) => {
    expect(extractVideoId(input)).toBe(expected);
  });

  it.each([["https://vimeo.com/123"], ["https://youtu.be/short"], [""], ["   "], [`not a url ${ID}`]])("returns null for %s", (input) => {
    expect(extractVideoId(input)).toBeNull();
  });
});

describe("durationSecs", () => {
  it("parses durations", () => {
    expect(durationSecs("1:02:03")).toBe(3723);
    expect(durationSecs("0:45")).toBe(45);
    expect(durationSecs("45")).toBe(45);
    expect(durationSecs("0:00")).toBeNull();
    expect(durationSecs("abc")).toBeNull();
    expect(durationSecs("")).toBeNull();
    expect(durationSecs("1:x")).toBeNull();
  });
});

describe("textOf", () => {
  it("reads simpleText, runs and strings", () => {
    expect(textOf("hi")).toBe("hi");
    expect(textOf({ simpleText: "simple" })).toBe("simple");
    expect(textOf({ runs: [{ text: "a" }, { text: "b" }] })).toBe("ab");
    expect(textOf(null)).toBe("");
    expect(textOf({})).toBe("");
  });
});

describe("youtubeThumbnail", () => {
  const fallback = `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`;
  it("keeps safe ytimg/https URLs", () => {
    expect(youtubeThumbnail("https://i.ytimg.com/vi/x/hq.jpg", ID)).toBe("https://i.ytimg.com/vi/x/hq.jpg");
    expect(youtubeThumbnail("https://i.ytimg.com:443/vi/x/hq.jpg", ID)).toBe("https://i.ytimg.com:443/vi/x/hq.jpg");
    expect(youtubeThumbnail("https://img.youtube.com/vi/x/0.jpg", ID)).toBe("https://img.youtube.com/vi/x/0.jpg");
    expect(youtubeThumbnail("https://i.ytimg.com/vi/x/hq.jpg?sqp=1", ID)).toBe("https://i.ytimg.com/vi/x/hq.jpg?sqp=1");
  });
  it.each([
    ["http://i.ytimg.com/vi/x/hq.jpg"],
    ["//i.ytimg.com/vi/x/hq.jpg"],
    ["https://evil.com/vi/x/hq.jpg"],
    ["https://evilytimg.com/vi/x/hq.jpg"],
    ["https://user@i.ytimg.com/vi/x/hq.jpg"],
    ["https://i.ytimg.com:8443/vi/x/hq.jpg"],
    ["https://i.ytimg.com/" + "a".repeat(290)],
    [null],
    [123],
  ])("falls back for %s", (value) => {
    expect(youtubeThumbnail(value, ID)).toBe(fallback);
  });
});

describe("extractBalancedJson", () => {
  it("handles nested braces, strings and escaped quotes", () => {
    const text = 'prefix  {"a":"};","b":{"c":[1,2],"d":"x\\"};y"}} suffix';
    const start = text.indexOf("{");
    const extracted = extractBalancedJson(text, start);
    expect(extracted).toBe('{"a":"};","b":{"c":[1,2],"d":"x\\"};y"}}');
    expect(JSON.parse(extracted!)).toEqual({ a: "};", b: { c: [1, 2], d: 'x"};y' } });
  });
  it("returns null when unclosed or not an object/array", () => {
    expect(extractBalancedJson('{"a":1', 0)).toBeNull();
    expect(extractBalancedJson('{"a":"unterminated}', 0)).toBeNull();
    expect(extractBalancedJson("hello", 0)).toBeNull();
    expect(extractBalancedJson("{bad}", 0)).toBeNull();
    expect(extractBalancedJson("   ", 0)).toBeNull();
  });
});

describe("parseSearchHtml", () => {
  it("parses videoRenderer entries in order and skips invalid/duplicate ids", () => {
    const results = parseSearchHtml(searchFixture);
    expect(results).toEqual([
      {
        videoId: ID,
        title: "One",
        author: "Artist",
        album: "",
        duration: 3723,
        art: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      },
      {
        videoId: ID2,
        title: "Two Song",
        author: "Long Author",
        album: "",
        duration: 45,
        art: "https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg",
        thumb: "https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg",
      },
    ]);
    expect(parseSearchHtml(searchFixture, 1)).toHaveLength(1);
  });

  it("skips duplicates and invalid ids and applies the limit", () => {
    const html = searchHtml({
      a: { videoRenderer: { videoId: "bad", title: { simpleText: "Bad" } } },
      b: { videoRenderer: { videoId: ID, title: { simpleText: "First" } } },
      c: { videoRenderer: { videoId: ID, title: { simpleText: "Dup" } } },
      d: { videoRenderer: { videoId: ID2, title: { simpleText: "Second" } } },
    });
    expect(parseSearchHtml(html).map((r) => r.title)).toEqual(["First", "Second"]);
    expect(parseSearchHtml(html, 1).map((r) => r.title)).toEqual(["First"]);
  });

  it("throws when ytInitialData is missing", () => {
    expect(() => parseSearchHtml("<html></html>")).toThrow("could not parse YouTube results");
  });
});

describe("parseWatchHtml", () => {
  it("detects the age gate meta tag", () => {
    const html = `<html><head><meta property="og:restrictions:age" content="18+"></head><body></body></html>`;
    expect(parseWatchHtml(html, ID)).toEqual({ ageRestricted: true });
  });

  it("detects AGE_CHECK_REQUIRED and age reason text", () => {
    expect(parseWatchHtml(playerHtml({ playabilityStatus: { status: "AGE_CHECK_REQUIRED" } }), ID)).toEqual({ ageRestricted: true });
    expect(
      parseWatchHtml(playerHtml({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm your age" } }), ID),
    ).toEqual({ ageRestricted: true });
    expect(
      parseWatchHtml(playerHtml({ playabilityStatus: { status: "AGE_VERIFICATION_REQUIRED" } }), ID),
    ).toEqual({ ageRestricted: true });
    expect(
      parseWatchHtml(playerHtml({ playabilityStatus: { status: "OK", desktopLegacyAgeGateReason: 1 } }), ID),
    ).toEqual({ ageRestricted: true });
  });

  it("returns details for an OK player response", () => {
    const html = playerHtml({ videoDetails: details(), playabilityStatus: { status: "OK" } });
    expect(parseWatchHtml(html, ID)).toEqual({
      ageRestricted: false,
      title: "Video Title",
      author: "Author Name",
      duration: 123,
      thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    });
  });

  it("returns ageRestricted null for non-OK statuses and null duration for 0 or >108000", () => {
    expect(
      parseWatchHtml(playerHtml({ videoDetails: details({ lengthSeconds: "0" }), playabilityStatus: { status: "LIVE_STREAM_OFFLINE" } }), ID),
    ).toEqual({ ageRestricted: null, title: "Video Title", author: "Author Name", duration: null, thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" });
    expect(
      parseWatchHtml(playerHtml({ videoDetails: details({ lengthSeconds: "200000" }), playabilityStatus: { status: "OK" } }), ID)?.duration,
    ).toBeNull();
  });

  it("returns empty for a videoId mismatch or missing player response", () => {
    expect(parseWatchHtml(playerHtml({ videoDetails: details({ videoId: ID2 }), playabilityStatus: { status: "OK" } }), ID)).toEqual({});
    expect(parseWatchHtml("<html><body>nothing</body></html>", ID)).toEqual({});
  });

  it("parses player JSON containing braces and quotes inside strings", () => {
    const html = playerHtml({ videoDetails: details({ title: "a }; b" }), playabilityStatus: { status: "OK" } });
    expect(parseWatchHtml(html, ID)).toMatchObject({ ageRestricted: false, title: "a }; b" });
  });
});

describe("createYoutube", () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("validates ids and extracts ids", () => {
    const yt = createYoutube();
    expect(yt.isValidVideoId(ID)).toBe(true);
    expect(yt.isValidVideoId("short")).toBe(false);
    expect(yt.isValidVideoId(123)).toBe(false);
    expect(yt.extractVideoId(`https://youtu.be/${ID}`)).toBe(ID);
  });

  it("searches YouTube with the expected request", async () => {
    const calls: Call[] = [];
    const yt = createYoutube({
      fetchImpl: async (input, init) => {
        calls.push({ url: urlOf(input), init });
        return new Response(searchFixture, { status: 200 });
      },
    });
    const results = await yt.search("lofi beats");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://www.youtube.com/results?search_query=lofi+beats");
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["User-Agent"]).toContain("Chrome/120.0");
    expect(headers["Accept-Language"]).toBe("en-US,en;q=0.9");
    expect(headers["Cookie"]).toBe("CONSENT=YES+1");
    expect(results.map((r) => r.videoId)).toEqual([ID, ID2]);
  });

  it("uses the API batch when a key is set and caches ratings", async () => {
    const calls: Call[] = [];
    let now = 0;
    const yt = createYoutube({
      apiKey: "test-key",
      nowMs: () => now,
      fetchImpl: async (input, init) => {
        calls.push({ url: urlOf(input), init });
        return json({
          items: [
            { id: ID, contentDetails: { duration: "PT1M", contentRating: { ytRating: "ytAgeRestricted" } } },
            { id: ID2, contentDetails: { duration: "PT1M" } },
            { id: "ignored", contentDetails: {} },
          ],
        });
      },
    });
    const ratings = await yt.videoAgeRatings([ID, ID2], { watchWait: 1 });
    expect(ratings).toEqual({ [ID]: true, [ID2]: false });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe("https://youtube.googleapis.com/youtube/v3/videos");
    expect(url.searchParams.get("part")).toBe("contentDetails");
    expect(url.searchParams.get("id")).toBe(`${ID},${ID2}`);
    expect(url.searchParams.get("fields")).toBe("items(id,contentDetails(duration,contentRating(ytRating)))");
    expect((calls[0].init?.headers as Record<string, string>)["X-Goog-Api-Key"]).toBe("test-key");

    const again = await yt.videoAgeRatings([ID, ID2], { watchWait: 1 });
    expect(again).toEqual({ [ID]: true, [ID2]: false });
    expect(calls).toHaveLength(1);

    // cache expires after 1800s
    now = 1_800_001;
    await yt.videoAgeRatings([ID, ID2], { watchWait: 1 });
    expect(calls).toHaveLength(2);
  });

  it("falls back to watch probing when the API fails, and caches the non-restricted result", async () => {
    const calls: Call[] = [];
    const yt = createYoutube({
      apiKey: "test-key",
      fetchImpl: async (input, init) => {
        const url = urlOf(input);
        calls.push({ url, init });
        if (url.includes("youtube.googleapis.com")) return new Response("nope", { status: 500 });
        if (url.includes("youtube.com/watch")) {
          return new Response(playerHtml({ videoDetails: details(), playabilityStatus: { status: "OK" } }), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      },
    });
    const ratings = await yt.videoAgeRatings([ID], { watchWait: 1 });
    expect(ratings).toEqual({ [ID]: false });
    expect(calls.filter((c) => c.url.includes("youtube.com/watch"))).toHaveLength(1);
    expect(yt.cachedMeta(ID)).toMatchObject({ videoId: ID, title: "Video Title", author: "Author Name", duration: 123 });

    const cached = await yt.videoAgeRatings([ID], { watchWait: 1 });
    expect(cached).toEqual({ [ID]: false });
    expect(calls).toHaveLength(2); // API failure + one watch probe, no further fetches
  });

  it("probes watch pages without a key and caches age-restricted results", async () => {
    const calls: Call[] = [];
    const yt = createYoutube({
      fetchImpl: async (input) => {
        const url = urlOf(input);
        calls.push({ url });
        return new Response(playerHtml({ playabilityStatus: { status: "AGE_CHECK_REQUIRED" } }), { status: 200 });
      },
    });
    expect(await yt.videoAgeRatings([ID], { watchWait: 1 })).toEqual({ [ID]: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://www.youtube.com/watch?v=${ID}&hl=en`);
    expect(await yt.videoAgeRatings([ID], { watchWait: 1 })).toEqual({ [ID]: true });
    expect(calls).toHaveLength(1);
  });

  it("linkItem uses oEmbed then watch fallback for missing duration", async () => {
    const calls: Call[] = [];
    const yt = createYoutube({
      fetchImpl: async (input, init) => {
        const url = urlOf(input);
        calls.push({ url, init });
        if (url.startsWith("https://www.youtube.com/oembed")) {
          return json({
            title: "OEmbed Title",
            author_name: "OEmbed Author",
            thumbnail_url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/oembed.jpg",
          });
        }
        return new Response(playerHtml({ videoDetails: details({ title: "Watch Title", author: "Watch Author" }), playabilityStatus: { status: "OK" } }), { status: 200 });
      },
    });
    const info = await yt.linkItem(ID);
    expect(info).toEqual({
      videoId: ID,
      title: "OEmbed Title",
      author: "OEmbed Author",
      duration: 123,
      thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/oembed.jpg",
      art: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent(`https://www.youtube.com/watch?v=${ID}`));
    expect((calls[0].init?.headers as Record<string, string>)["User-Agent"]).toContain("Chrome/120.0");
  });

  it("linkItem falls back to watch details when oEmbed fails", async () => {
    const yt = createYoutube({
      fetchImpl: async (input) => {
        const url = urlOf(input);
        if (url.startsWith("https://www.youtube.com/oembed")) throw new Error("oembed down");
        return new Response(playerHtml({ videoDetails: details(), playabilityStatus: { status: "OK" } }), { status: 200 });
      },
    });
    expect(await yt.linkItem(ID)).toEqual({
      videoId: ID,
      title: "Video Title",
      author: "Author Name",
      duration: 123,
      thumb: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
      art: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
    });
  });

  it("linkItem tolerates every fetch failing", async () => {
    const yt = createYoutube({
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    expect(await yt.linkItem(ID)).toEqual({
      videoId: ID,
      title: `YouTube video ${ID}`,
      author: "",
      duration: null,
      thumb: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
      art: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
    });
  });

  it("linkItem sanitizes an unsafe oEmbed thumbnail", async () => {
    const yt = createYoutube({
      fetchImpl: async (input) => {
        const url = urlOf(input);
        if (url.startsWith("https://www.youtube.com/oembed")) {
          return json({ title: "T", author_name: "A", thumbnail_url: "http://evil.example/x.jpg" });
        }
        return new Response(playerHtml({ videoDetails: details(), playabilityStatus: { status: "OK" } }), { status: 200 });
      },
    });
    const info = await yt.linkItem(ID);
    expect(info.thumb).toBe(`https://i.ytimg.com/vi/${ID}/hqdefault.jpg`);
    expect(info.duration).toBe(123);
  });

  it("aborts probes that hang past watchWait and caches null", async () => {
    let aborted = false;
    let watchCalls = 0;
    const yt = createYoutube({
      fetchImpl: (input, init) => {
        const url = urlOf(input);
        if (url.includes("youtube.com/watch")) {
          watchCalls += 1;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        throw new Error(`unexpected ${url}`);
      },
    });
    const started = Date.now();
    const ratings = await yt.videoAgeRatings([ID], { watchWait: 0.05 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(30);
    expect(elapsed).toBeLessThan(1000);
    expect(ratings[ID] ?? null).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(aborted).toBe(true);

    // the aborted probe cached null for 30s; a new call within that window uses the cache
    expect(await yt.videoAgeRatings([ID], { watchWait: 0.05 })).toEqual({ [ID]: null });
    expect(watchCalls).toBe(1);
  });
});
