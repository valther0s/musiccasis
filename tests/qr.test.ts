import { describe, expect, it } from "vitest";
import { qrSvg } from "../lib/qr";

describe("qrSvg", () => {
  it("renders an SVG string", async () => {
    const svg = await qrSvg("https://music.example/r/x#invite=abc");
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("</svg>");
  });
});
