import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { PasswordHash } from "./types";

export const HOST_COOKIE = "__Host-wmh";
export const ADMIN_COOKIE = "__Host-wma";
export const GUEST_COOKIE = "__Host-wmg";
export const LEGACY_GUEST_COOKIE = "wmg";
export const COOKIE_MAX_AGE = 14 * 86400;
export const RATE_WINDOW = 40;
export const MAX_RATE_HITS = 5;
export const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;

const HEX_RE = /^[0-9a-fA-F]+$/;

export function hashToken(token: string): string {
  return createHash("sha256").update("wm.tok." + (token || ""), "utf8").digest("hex");
}

export function hashPassword(password: string, salt?: Buffer): PasswordHash {
  const saltBytes = salt ?? randomBytes(16);
  const key = scryptSync(password, saltBytes, 64, { N: 16384, r: 8, p: 1, maxmem: 2 ** 25 });
  return { salt: saltBytes.toString("hex"), hash: key.toString("hex") };
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function verifyPassword(password: string, saved: unknown): boolean {
  try {
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
    const { salt, hash } = saved as { salt?: unknown; hash?: unknown };
    if (typeof salt !== "string" || typeof hash !== "string" || !salt || !hash) return false;
    if (!HEX_RE.test(salt) || salt.length % 2 !== 0) return false;
    const computed = hashPassword(password, Buffer.from(salt, "hex")).hash;
    return timingSafeEqualStr(computed, hash);
  } catch {
    return false;
  }
}

export function cookieName(roomKey: string, prefix: string): string {
  return prefix + "_" + createHash("sha256").update(roomKey, "utf8").digest("hex").slice(0, 12);
}

export function parseCookie(header: string | null, name: string): string {
  for (const part of (header ?? "").split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1);
    if (key === name && TOKEN_RE.test(value)) return value;
  }
  return "";
}

export function authCookie(name: string, raw: string, maxAge = COOKIE_MAX_AGE): string {
  return `${name}=${raw}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

function inviteKey(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

export function encryptInvite(pin: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", inviteKey(secret), iv, { authTagLength: 16 });
  const ciphertext = Buffer.concat([cipher.update(pin, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function decryptInvite(invite: string, secret: string): string {
  if (typeof invite !== "string" || !invite || !/^[A-Za-z0-9_-]+$/.test(invite)) return "";
  try {
    const raw = Buffer.from(invite, "base64url");
    if (raw.length < 29) return "";
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", inviteKey(secret), iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return /^[\x00-\x7f]*$/.test(plain) ? plain : "";
  } catch {
    return "";
  }
}
