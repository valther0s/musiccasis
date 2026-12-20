import type { Deps, ReqCtx } from "../lib/rooms";
import { createMemoryStore, type RoomStore } from "../lib/store";
import type { Youtube } from "../lib/types";
import { createYoutube } from "../lib/youtube";

export const PUBLIC = "https://music.example";
export const SECRET = "test-secret";

export interface Env {
  deps: Deps;
  store: RoomStore;
  setNow(n: number): void;
  advance(seconds: number): void;
}

export function makeEnv(opts: { store?: RoomStore; youtube?: Partial<Youtube>; start?: number; secret?: string } = {}): Env {
  let now = opts.start ?? 1000;
  const store = opts.store ?? createMemoryStore();
  const youtube: Youtube = { ...createYoutube(), ...opts.youtube };
  const deps: Deps = { store, youtube, secret: opts.secret ?? SECRET, now: () => now };
  return {
    deps,
    store,
    setNow: (n) => {
      now = n;
    },
    advance: (seconds) => {
      now += seconds;
    },
  };
}

export function req(env: Env, opts: { cookie?: string | null; origin?: string | null; publicUrl?: string } = {}): ReqCtx {
  return {
    deps: env.deps,
    cookieHeader: opts.cookie ?? null,
    originHeader: opts.origin ?? null,
    publicUrl: opts.publicUrl ?? PUBLIC,
  };
}

export function cookieHeaderFor(pair: string): string {
  return pair.split(";")[0];
}
