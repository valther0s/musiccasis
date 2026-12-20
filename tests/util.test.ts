import { describe, expect, it } from "vitest";
import { cleanStr, numDur } from "../lib/util";

describe("numDur", () => {
  it("accepts positive whole seconds up to one day", () => {
    expect(numDur("123")).toBe(123);
    expect(numDur(123.9)).toBe(123);
    expect(numDur(86400)).toBe(86400);
  });
  it.each([[0], [-5], [86401], ["abc"], [null], [undefined], [Infinity], [-Infinity], [NaN], [""], [{}]])(
    "rejects %s",
    (value) => {
      expect(numDur(value)).toBeNull();
    },
  );
});

describe("cleanStr", () => {
  it("removes control characters, trims and slices", () => {
    expect(cleanStr("a\u0001b\n  c  ", 10)).toBe("ab  c");
    expect(cleanStr("  hello world  ", 5)).toBe("hello");
    expect(cleanStr("สวัสดีครับ", 4)).toBe("สวัส");
  });
  it("coerces values like Python `str(value or '')`", () => {
    expect(cleanStr(0, 10)).toBe("");
    expect(cleanStr(false, 10)).toBe("");
    expect(cleanStr(null, 10)).toBe("");
    expect(cleanStr(undefined, 10)).toBe("");
    expect(cleanStr(123, 10)).toBe("123");
    expect(cleanStr("x", 0)).toBe("");
  });
});
