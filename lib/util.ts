export function cleanStr(value: unknown, limit: number): string {
  const s = Array.from(String(value || ""))
    .filter((ch) => ch >= " ")
    .join("")
    .trim();
  return Array.from(s).slice(0, limit).join("");
}

export function numDur(value: unknown): number | null {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return null;
  const n = Math.trunc(num);
  return n > 0 && n <= 86400 ? n : null;
}
