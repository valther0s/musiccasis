import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../lib/config";

const base = {
  FIREBASE_PROJECT_ID: "demo-project",
  FIREBASE_CLIENT_EMAIL: "svc@demo-project.iam.gserviceaccount.com",
  FIREBASE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nKEY\\n-----END PRIVATE KEY-----",
  WATERMUSIC_SECRET: "s3cret",
};

describe("loadConfig", () => {
  for (const name of ["FIREBASE_PROJECT_ID", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY", "WATERMUSIC_SECRET"]) {
    it(`throws ConfigError naming ${name} when missing`, () => {
      const env = { ...base, [name]: undefined };
      expect(() => loadConfig(env)).toThrow(ConfigError);
      expect(() => loadConfig(env)).toThrow(name);
    });
  }

  it("applies defaults and strips trailing slash from publicUrl", () => {
    const cfg = loadConfig(base);
    expect(cfg.firebaseProjectId).toBe("demo-project");
    expect(cfg.firebaseClientEmail).toBe(base.FIREBASE_CLIENT_EMAIL);
    expect(cfg.youtubeApiKey).toBe("");
    expect(cfg.publicUrl).toBe("");
    expect(cfg.secret).toBe("s3cret");

    const withUrl = loadConfig({ ...base, WATERMUSIC_PUBLIC_URL: "https://music.example/", WATERMUSIC_YOUTUBE_API_KEY: "k" });
    expect(withUrl.publicUrl).toBe("https://music.example");
    expect(withUrl.youtubeApiKey).toBe("k");
  });

  it("turns literal \\n in FIREBASE_PRIVATE_KEY into real newlines", () => {
    const cfg = loadConfig(base);
    expect(cfg.firebasePrivateKey).toContain("\n");
    expect(cfg.firebasePrivateKey).not.toContain("\\n");
    expect(cfg.firebasePrivateKey.split("\n")).toEqual(["-----BEGIN PRIVATE KEY-----", "KEY", "-----END PRIVATE KEY-----"]);
  });

  it("unwraps a double-quoted private key before converting newlines", () => {
    const cfg = loadConfig({ ...base, FIREBASE_PRIVATE_KEY: '"-----BEGIN\\nKEY-----"' });
    expect(cfg.firebasePrivateKey).toBe("-----BEGIN\nKEY-----");
  });
});
