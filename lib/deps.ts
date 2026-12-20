import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import type { Config } from "./config";
import { createFirebaseStore } from "./firebase-store";
import type { Deps } from "./rooms";
import type { RoomStore } from "./store";
import type { Youtube } from "./types";
import { createYoutube } from "./youtube";

export function createDeps(
  config: Config,
  overrides: { store?: RoomStore; youtube?: Youtube; now?: () => number } = {},
): Deps {
  let store = overrides.store;
  if (!store) {
    const app =
      getApps().find((a) => a.name === "watermusic") ??
      initializeApp(
        {
          credential: cert({
            projectId: config.firebaseProjectId,
            clientEmail: config.firebaseClientEmail,
            privateKey: config.firebasePrivateKey,
          }),
        },
        "watermusic",
      );
    store = createFirebaseStore(getFirestore(app));
  }
  return {
    store,
    youtube: overrides.youtube ?? createYoutube({ apiKey: config.youtubeApiKey }),
    now: overrides.now ?? (() => Date.now() / 1000),
    secret: config.secret,
  };
}
