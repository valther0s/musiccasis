import { VIDEO_ID_RE, type VideoInfo, type Youtube, type YoutubeResult } from "./types";
import { youtubeThumbnail } from "./util";

export { youtubeThumbnail };

export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

const AGE_WORKERS = 14;
const AGE_CACHE_MAX = 1024;
const AGE_NULL_TTL_SEC = 30;
const AGE_BOOL_TTL_SEC = 1800;
const WATCH_MAX_BYTES = 2 * 1024 * 1024;
const API_MAX_BYTES = 64 * 1024;

export interface WatchDetails {
  ageRestricted?: boolean | null;
  title?: string;
  author?: string;
  duration?: number | null;
  thumb?: string;
}

export interface YoutubeOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function isValidVideoId(id: unknown): id is string {
  return typeof id === "string" && VIDEO_ID_RE.test(id);
}

export function extractVideoId(url: string): string | null {
  const value = (url || "").trim();
  if (VIDEO_ID_RE.test(value)) return value;
  const patterns = [
    /(?:youtube\.com\/watch\?(?:[^&\s]*&)*v=)([A-Za-z0-9_-]{11})/,
    /(?:youtu\.be\/)([A-Za-z0-9_-]{11})/,
    /(?:youtube\.com\/shorts\/)([A-Za-z0-9_-]{11})/,
    /(?:youtube\.com\/embed\/)([A-Za-z0-9_-]{11})/,
    /(?:youtube\.com\/live\/)([A-Za-z0-9_-]{11})/,
    /(?:music\.youtube\.com\/watch\?(?:[^&\s]*&)*v=)([A-Za-z0-9_-]{11})/,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match) return match[1];
  }
  return null;
}

export function textOf(node: unknown): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if ("simpleText" in obj) return typeof obj.simpleText === "string" ? obj.simpleText : "";
    if (Array.isArray(obj.runs)) {
      return obj.runs
        .map((run) => (run && typeof run === "object" && typeof (run as { text?: unknown }).text === "string" ? (run as { text: string }).text : ""))
        .join("");
    }
  }
  return "";
}

export function durationSecs(text: string): number | null {
  const value = (text || "").trim();
  if (!value) return null;
  const parts = value.split(":");
  const nums: number[] = [];
  for (const part of parts) {
    const p = part.trim();
    if (!/^[+-]?\d+$/.test(p)) return null;
    nums.push(Number(p));
  }
  let secs = 0;
  for (const n of nums) secs = secs * 60 + n;
  return secs || null;
}

export function extractBalancedJson(text: string, startIndex: number): string | null {
  let i = startIndex;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (i >= text.length) return null;
  const first = text[i];
  if (first !== "{" && first !== "[") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        const candidate = text.slice(i, j + 1);
        try {
          JSON.parse(candidate);
        } catch {
          return null;
        }
        return candidate;
      }
      if (depth < 0) return null;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseSearchHtml(html: string, limit = 12): YoutubeResult[] {
  const match = html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/);
  if (!match) throw new Error("could not parse YouTube results");
  const data: unknown = JSON.parse(match[1]);
  const found: YoutubeResult[] = [];
  const seen = new Set<string>();

  const walk = (node: unknown): void => {
    if (found.length >= limit) return;
    if (Array.isArray(node)) {
      for (const value of node) walk(value);
      return;
    }
    if (!isRecord(node)) return;
    const vr = node.videoRenderer;
    if (isRecord(vr)) {
      const vid = vr.videoId;
      if (typeof vid === "string" && VIDEO_ID_RE.test(vid) && !seen.has(vid)) {
        seen.add(vid);
        const thumbnail = isRecord(vr.thumbnail) ? vr.thumbnail : {};
        const thumbs = Array.isArray(thumbnail.thumbnails) ? thumbnail.thumbnails : [];
        const last = thumbs.length ? thumbs[thumbs.length - 1] : undefined;
        let thumb =
          isRecord(last) && typeof last.url === "string" && last.url
            ? last.url
            : `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
        if (thumb.startsWith("//")) thumb = "https:" + thumb;
        thumb = youtubeThumbnail(thumb, vid);
        const art = thumb.replace(/\/[^/]+$/, "/hqdefault.jpg");
        found.push({
          videoId: vid,
          title: textOf(vr.title),
          author: textOf(vr.ownerText) || textOf(vr.longBylineText),
          album: "",
          duration: durationSecs(textOf(vr.lengthText)),
          art,
          thumb,
        });
      }
    }
    for (const value of Object.values(node)) walk(value);
  };

  walk(data);
  return found;
}

export function parseWatchHtml(html: string, videoId: string): WatchDetails {
  const head = html.split("</head>")[0];
  if (/<meta\s+property=["']og:restrictions:age["']\s+content=["']18\+?["']/.test(head)) {
    return { ageRestricted: true };
  }
  const marker = "var ytInitialPlayerResponse = ";
  const at = html.indexOf(marker);
  if (at === -1) return {};
  const raw = extractBalancedJson(html, at + marker.length);
  if (!raw) return {};
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(data)) return {};

  const details = isRecord(data.videoDetails) ? data.videoDetails : {};
  if (details.videoId !== undefined && details.videoId !== videoId) return {};
  const playback = isRecord(data.playabilityStatus) ? data.playabilityStatus : {};
  const status = playback.status;
  const reason = textOf(playback.reason).toLowerCase();
  if (
    status === "AGE_CHECK_REQUIRED" ||
    status === "AGE_VERIFICATION_REQUIRED" ||
    Boolean(playback.desktopLegacyAgeGateReason) ||
    ["confirm your age", "verify your age", "age-restricted", "age restricted"].some((phrase) => reason.includes(phrase))
  ) {
    return { ageRestricted: true };
  }

  const thumbInfo = isRecord(details.thumbnail) ? details.thumbnail : {};
  const thumbs = Array.isArray(thumbInfo.thumbnails) ? thumbInfo.thumbnails : [];
  const lastThumb = thumbs.length ? thumbs[thumbs.length - 1] : undefined;
  const rawSecs = Number(details.lengthSeconds || 0);
  const secs = Number.isFinite(rawSecs) ? Math.trunc(rawSecs) : 0;
  return {
    ageRestricted: status === "OK" ? false : null,
    title: typeof details.title === "string" ? details.title : "",
    author: typeof details.author === "string" ? details.author : "",
    duration: secs === 0 || secs > 108000 ? null : secs,
    thumb: isRecord(lastThumb) && typeof lastThumb.url === "string" ? lastThumb.url : "",
  };
}

function artFromThumb(thumb: string): string {
  return thumb.split("?")[0].replace(/\/[^/]+$/, "/hqdefault.jpg");
}

async function readTextLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      const piece = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(piece);
      total += piece.byteLength;
      if (piece.byteLength < value.byteLength) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

function combineSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([timeout, external]) : timeout;
}

export function createYoutube(opts: YoutubeOptions = {}): Youtube {
  const apiKey = opts.apiKey ?? "";
  const fetchImpl: typeof fetch = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const nowMs = opts.nowMs ?? Date.now;

  const metaCache = new Map<string, YoutubeResult>();
  type AgeEntry = { rating: boolean | null; expiresAtMs: number };
  const ageCache = new Map<string, AgeEntry>();
  let apiInFlight = 0;

  type ProbeTask = { videoId: string; controller: AbortController; promise: Promise<void>; settled: boolean };
  const pending = new Map<string, ProbeTask>();

  function cachedMeta(id: string): YoutubeResult | null {
    return metaCache.get(id) ?? null;
  }

  function storeMeta(id: string, info: VideoInfo): void {
    if (metaCache.size > 512) metaCache.clear();
    metaCache.set(id, { ...info });
  }

  function cachedAgeRatings(ids: string[]): Record<string, boolean | null> {
    const now = nowMs();
    const out: Record<string, boolean | null> = {};
    for (const id of ids) {
      const entry = ageCache.get(id);
      if (entry && entry.expiresAtMs > now) out[id] = entry.rating;
    }
    return out;
  }

  function storeAgeRatings(ratings: Record<string, boolean | null>): void {
    const now = nowMs();
    for (const [vid, rating] of Object.entries(ratings)) {
      const previous = ageCache.get(vid);
      if (previous && previous.expiresAtMs > now && (rating === null || previous.rating === true)) continue;
      const entry: AgeEntry = { rating, expiresAtMs: now + (rating === null ? AGE_NULL_TTL_SEC : AGE_BOOL_TTL_SEC) * 1000 };
      ageCache.delete(vid);
      ageCache.set(vid, entry);
    }
    while (ageCache.size > AGE_CACHE_MAX) {
      const first = ageCache.keys().next().value;
      if (first === undefined) break;
      ageCache.delete(first);
    }
  }

  async function search(term: string): Promise<YoutubeResult[]> {
    const url = "https://www.youtube.com/results?" + new URLSearchParams({ search_query: term }).toString();
    const res = await fetchImpl(url, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1" },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`YouTube search HTTP ${res.status}`);
    const html = await res.text();
    return parseSearchHtml(html);
  }

  async function watchDetails(videoId: string, timeoutMs: number, external?: AbortSignal): Promise<WatchDetails> {
    const url = `https://www.youtube.com/watch?v=${videoId}&hl=en`;
    const res = await fetchImpl(url, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1" },
      signal: combineSignal(timeoutMs, external),
    });
    if (!res.ok) throw new Error(`YouTube watch HTTP ${res.status}`);
    const html = await readTextLimited(res, WATCH_MAX_BYTES);
    return parseWatchHtml(html, videoId);
  }

  async function apiAgeRatings(videoIds: string[]): Promise<Record<string, boolean>> {
    if (!videoIds.length || !apiKey || apiInFlight >= 4) return {};
    apiInFlight += 1;
    try {
      const params = new URLSearchParams({
        part: "contentDetails",
        id: videoIds.join(","),
        fields: "items(id,contentDetails(duration,contentRating(ytRating)))",
      });
      const url = `https://youtube.googleapis.com/youtube/v3/videos?${params.toString()}`;
      const res = await fetchImpl(url, {
        headers: { "X-Goog-Api-Key": apiKey },
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) throw new Error(`YouTube API HTTP ${res.status}`);
      const data: unknown = JSON.parse(await readTextLimited(res, API_MAX_BYTES));
      const items = isRecord(data) && Array.isArray(data.items) ? data.items : [];
      const out: Record<string, boolean> = {};
      for (const item of items) {
        if (!isRecord(item)) continue;
        const id = item.id;
        const contentDetails = item.contentDetails;
        if (typeof id === "string" && videoIds.includes(id) && isRecord(contentDetails)) {
          const rating = isRecord(contentDetails.contentRating) ? contentDetails.contentRating.ytRating : undefined;
          out[id] = rating === "ytAgeRestricted";
        }
      }
      return out;
    } catch {
      return {};
    } finally {
      apiInFlight -= 1;
    }
  }

  async function probeWatchAge(videoId: string, signal: AbortSignal): Promise<void> {
    let details: WatchDetails = {};
    try {
      details = await watchDetails(videoId, 2000, signal);
    } catch {
      details = {};
    }
    const { ageRestricted, ...rest } = details;
    const rating = ageRestricted ?? null;
    storeAgeRatings({ [videoId]: rating });
    if (rating === false && rest.title && rest.author && !metaCache.has(videoId)) {
      const thumb = youtubeThumbnail(rest.thumb, videoId);
      storeMeta(videoId, {
        videoId,
        title: rest.title,
        author: rest.author,
        duration: rest.duration ?? null,
        thumb,
        art: artFromThumb(thumb),
      });
    }
  }

  function queueAgeProbe(videoId: string, maxPending: number): ProbeTask | null {
    const existing = pending.get(videoId);
    if (existing) return existing;
    const entry = ageCache.get(videoId);
    if ((entry && entry.expiresAtMs > nowMs()) || pending.size >= maxPending) return null;
    const controller = new AbortController();
    const task: ProbeTask = { videoId, controller, promise: Promise.resolve(), settled: false };
    pending.set(videoId, task);
    task.promise = probeWatchAge(videoId, controller.signal)
      .catch(() => {})
      .finally(() => {
        task.settled = true;
        if (pending.get(videoId) === task) pending.delete(videoId);
      });
    return task;
  }

  async function videoAgeRatings(
    ids: string[],
    o: { watchWait: number; reservedSlots?: number },
  ): Promise<Record<string, boolean | null>> {
    const cached = cachedAgeRatings(ids);
    const missing = ids.filter((id) => !(id in cached));
    const checked = await apiAgeRatings(missing);
    storeAgeRatings(checked);
    const maxPending = AGE_WORKERS - (o.reservedSlots ?? 0);
    const tasks: ProbeTask[] = [];
    for (const vid of missing) {
      if (vid in checked) continue;
      const task = queueAgeProbe(vid, maxPending);
      if (task) tasks.push(task);
    }
    if (tasks.length) {
      const allDone = Promise.allSettled(tasks.map((t) => t.promise));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, o.watchWait * 1000));
      });
      await Promise.race([allDone, wait]);
      if (timer !== undefined) clearTimeout(timer);
      for (const task of tasks) {
        if (!task.settled) task.controller.abort();
      }
    }
    return cachedAgeRatings(ids);
  }

  async function linkItem(videoId: string): Promise<VideoInfo> {
    const item: VideoInfo = {
      videoId,
      title: "",
      author: "",
      duration: null,
      thumb: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      art: "",
    };
    try {
      const url =
        "https://www.youtube.com/oembed?format=json&url=" +
        encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);
      const res = await fetchImpl(url, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`oEmbed HTTP ${res.status}`);
      const data: unknown = JSON.parse(await res.text());
      if (isRecord(data)) {
        if (typeof data.title === "string") item.title = data.title;
        if (typeof data.author_name === "string") item.author = data.author_name;
        if (typeof data.thumbnail_url === "string" && data.thumbnail_url) item.thumb = data.thumbnail_url;
      }
    } catch {
      // oEmbed is best-effort
    }

    if (!item.title || !item.author || item.duration === null) {
      try {
        const details = await watchDetails(videoId, 12000);
        const rating = details.ageRestricted;
        if (rating !== undefined && rating !== null) storeAgeRatings({ [videoId]: rating });
        if (details.title && !item.title) item.title = details.title;
        if (details.author && !item.author) item.author = details.author;
        if (details.duration && item.duration === null) item.duration = details.duration;
        if (details.thumb && !item.thumb) item.thumb = details.thumb;
      } catch {
        // watch fallback is best-effort
      }
    }

    if (!item.title) item.title = `YouTube video ${videoId}`;
    item.thumb = youtubeThumbnail(item.thumb, videoId);
    item.art = artFromThumb(item.thumb);
    return item;
  }

  return {
    search,
    extractVideoId,
    isValidVideoId,
    videoAgeRatings,
    cachedMeta,
    storeMeta,
    linkItem,
  };
}
