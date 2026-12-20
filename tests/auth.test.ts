import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ADMIN_COOKIE,
  COOKIE_MAX_AGE,
  GUEST_COOKIE,
  HOST_COOKIE,
  LEGACY_GUEST_COOKIE,
  MAX_RATE_HITS,
  RATE_WINDOW,
  TOKEN_RE,
  authCookie,
  cookieName,
  decryptInvite,
  encryptInvite,
  hashPassword,
  hashToken,
  parseCookie,
  timingSafeEqualStr,
  verifyPassword,
} from "../lib/auth";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const TOKEN = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"; // 43 chars

describe("constants", () => {
  it("matches the Python values", () => {
    expect(HOST_COOKIE).toBe("__Host-wmh");
    expect(ADMIN_COOKIE).toBe("__Host-wma");
    expect(GUEST_COOKIE).toBe("__Host-wmg");
    expect(LEGACY_GUEST_COOKIE).toBe("wmg");
    expect(COOKIE_MAX_AGE).toBe(14 * 86400);
    expect(RATE_WINDOW).toBe(40);
    expect(MAX_RATE_HITS).toBe(5);
    expect(TOKEN_RE.test(TOKEN)).toBe(true);
    expect(TOKEN_RE.test("a".repeat(21))).toBe(false);
    expect(TOKEN_RE.test("a".repeat(65))).toBe(false);
  });
});

describe("passwords", () => {
  it("hashes and verifies a password round-trip", () => {
    const saved = hashPassword("correct horse");
    expect(saved.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(saved.hash).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyPassword("correct horse", saved)).toBe(true);
    expect(verifyPassword("wrong horse", saved)).toBe(false);
  });

  it("uses a supplied salt", () => {
    const salt = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const a = hashPassword("pw", salt);
    const b = hashPassword("pw", salt);
    expect(a).toEqual(b);
    expect(a.salt).toBe(salt.toString("hex"));
  });

  it.each([[null], [[]], [{ salt: "zz", hash: "00" }], [{ salt: "00" }], [{ hash: "00" }], ["x"], [{ salt: 12, hash: 34 }], [{ salt: "00", hash: 12 }]])(
    "rejects malformed saved hash %j",
    (saved) => {
      expect(verifyPassword("pw", saved)).toBe(false);
    },
  );
});

describe("tokens and cookies", () => {
  it("hashes tokens with the wm.tok. prefix", () => {
    expect(hashToken("abc")).toBe(sha("wm.tok.abc"));
    expect(hashToken("")).toBe(sha("wm.tok."));
  });

  it("computes cookie names from sha256 of the room key", () => {
    expect(cookieName("Party", HOST_COOKIE)).toBe("__Host-wmh_" + sha("Party").slice(0, 12));
    expect(cookieName("Party", HOST_COOKIE)).toHaveLength("__Host-wmh_".length + 12);
  });

  it("parses the named cookie among others", () => {
    const header = `foo=bar; ${cookieName("Party", HOST_COOKIE)}=${TOKEN}; baz=qux`;
    expect(parseCookie(header, cookieName("Party", HOST_COOKIE))).toBe(TOKEN);
    expect(parseCookie(header, "missing")).toBe("");
    expect(parseCookie(null, "missing")).toBe("");
  });

  it("rejects cookie values failing TOKEN_RE and ignores malformed parts", () => {
    const name = cookieName("Party", GUEST_COOKIE);
    expect(parseCookie(`junk; =nope; ${name}=short`, name)).toBe("");
    expect(parseCookie(`${name}=${"a".repeat(65)}`, name)).toBe("");
    expect(parseCookie(`${name}=bad%value${"a".repeat(30)}`, name)).toBe("");
    expect(parseCookie(`${name}=`, name)).toBe("");
  });

  it("formats auth cookies exactly", () => {
    expect(authCookie("n", "raw", 1209600)).toBe("n=raw; Path=/; Max-Age=1209600; HttpOnly; Secure; SameSite=Strict");
    expect(authCookie("n", "raw")).toBe(`n=raw; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Strict`);
    expect(authCookie("n", "", 0)).toContain("Max-Age=0;");
  });

  it("compares strings safely", () => {
    expect(timingSafeEqualStr("abc", "abc")).toBe(true);
    expect(timingSafeEqualStr("abc", "abd")).toBe(false);
    expect(timingSafeEqualStr("abc", "abcd")).toBe(false);
    expect(timingSafeEqualStr("", "")).toBe(true);
  });
});

describe("invite tokens", () => {
  const secret = "test-secret";

  it("round-trips a 6-digit PIN", () => {
    const token = encryptInvite("123456", secret);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decryptInvite(token, secret)).toBe("123456");
  });

  it("encrypts the same PIN differently each time", () => {
    expect(encryptInvite("123456", secret)).not.toBe(encryptInvite("123456", secret));
  });

  it("returns empty string for bad inputs, wrong secret or tampering", () => {
    const token = encryptInvite("123456", secret);
    expect(decryptInvite(token, "other-secret")).toBe("");
    const flipped = (token[0] === "A" ? "B" : "A") + token.slice(1);
    expect(decryptInvite(flipped, secret)).toBe("");
    expect(decryptInvite(token.slice(0, -4), secret)).toBe("");
    expect(decryptInvite("", secret)).toBe("");
    expect(decryptInvite("not valid base64url!!", secret)).toBe("");
    expect(decryptInvite(token, "")).toBe("");
    expect((decryptInvite as (a: unknown, b: string) => string)(null, secret)).toBe("");
    expect((decryptInvite as (a: unknown, b: string) => string)(12345, secret)).toBe("");
  });
});
