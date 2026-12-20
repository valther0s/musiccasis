export function cleanStr(value: unknown, limit: number): string {
  const s = Array.from(String(value || ""))
    .filter((ch) => ch >= " ")
    .join("")
    .trim();
  return Array.from(s).slice(0, limit).join("");
}

export function youtubeThumbnail(value: unknown, videoId: string): string {
  const fallback = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  if (typeof value !== "string" || value.length > 300) return fallback;
  try {
    const url = new URL(value);
    const authority = value.slice(value.indexOf("://") + 3).split(/[/?#]/)[0];
    const host = url.hostname;
    if (
      url.protocol === "https:" &&
      !authority.includes("@") &&
      url.port === "" &&
      (host.endsWith(".ytimg.com") || host === "img.youtube.com")
    ) {
      return value;
    }
  } catch {
    // not a URL; fall through to the default thumbnail
  }
  return fallback;
}

export function numDur(value: unknown): number | null {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return null;
  const n = Math.trunc(num);
  return n > 0 && n <= 86400 ? n : null;
}
