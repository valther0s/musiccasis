import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../lib/config";
import { createDeps } from "../lib/deps";
import { createMemoryStore } from "../lib/store";
import type { Youtube } from "../lib/types";

const config = {
  firebaseProjectId: "demo-project",
  firebaseClientEmail: "svc@demo-project.iam.gserviceaccount.com",
  firebasePrivateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
  secret: "test-secret",
  youtubeApiKey: "",
  publicUrl: "",
};

const fakeYoutube: Youtube = {
  search: async () => [],
  extractVideoId: () => null,
  isValidVideoId: (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id),
  videoAgeRatings: async () => ({}),
  cachedMeta: () => null,
  storeMeta: () => {},
  linkItem: async () => {
    throw new Error("not used");
  },
};

describe("createDeps", () => {
  it("returns overrides without constructing defaults", () => {
    const store = createMemoryStore();
    const now = () => 123;
    const deps = createDeps(config, { store, youtube: fakeYoutube, now });
    expect(deps.store).toBe(store);
    expect(deps.youtube).toBe(fakeYoutube);
    expect(deps.now).toBe(now);
    expect(deps.secret).toBe("test-secret");
  });

  it("builds default deps from config without network access", () => {
    const cfg = loadConfig({
      FIREBASE_PROJECT_ID: config.firebaseProjectId,
      FIREBASE_CLIENT_EMAIL: config.firebaseClientEmail,
      FIREBASE_PRIVATE_KEY: config.firebasePrivateKey,
      WATERMUSIC_SECRET: config.secret,
    });
    const deps = createDeps(cfg);
    expect(typeof deps.store.getRoom).toBe("function");
    expect(typeof deps.youtube.linkItem).toBe("function");
    expect(typeof deps.now()).toBe("number");
    expect(deps.secret).toBe("test-secret");
  });
});
