import { afterEach, describe, expect, it, vi } from "vitest";
import { createSweeper } from "../lib/cleanup";
import { createMemoryStore, type RoomStore } from "../lib/store";
import { makeRoom } from "./fixtures";

const setup = (store: RoomStore, start = 1000) => {
  let now = start;
  const sweep = createSweeper({ store, now: () => now });
  return { sweep, setNow: (n: number) => (now = n) };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createSweeper", () => {
  it("closes an expired open room and deletes it only after the TTL", async () => {
    const store = createMemoryStore([makeRoom("expired", { host_seen: 699, seq: 0 })]);
    const { sweep, setNow } = setup(store);

    await sweep(); // now = 1000; cutoff = 700; host_seen 699 is 301s old
    let row = await store.getRoom("expired");
    expect(row?.data.closed).toBe("timeout");
    expect(row?.data.closed_at).toBe(1000);
    expect(row?.data.seq).toBe(1);
    expect(row?.version).toBe(1);

    setNow(1300); // exactly 300s after close: not old enough
    await sweep();
    expect(await store.getRoom("expired")).not.toBeNull();

    setNow(1361); // 361s after close and 61s after the previous sweep (passes throttle): deleted
    await sweep();
    expect(await store.getRoom("expired")).toBeNull();
  });

  it("leaves a room with fresh host presence untouched", async () => {
    const store = createMemoryStore([makeRoom("fresh", { host_seen: 800, seq: 0 })]);
    const { sweep } = setup(store, 1000); // cutoff = 700, host_seen 800 is fresh
    await sweep();
    const row = await store.getRoom("fresh");
    expect(row?.data.closed).toBeNull();
    expect(row?.data.seq).toBe(0);
    expect(row?.version).toBe(0);
  });

  it("does not close a room whose host reported again after it was listed", async () => {
    const inner = createMemoryStore([makeRoom("r", { host_seen: 100 })]);
    const store: RoomStore = {
      ...inner,
      async listExpiredHostKeys() {
        await inner.updateRoom("r", 0, makeRoom("r", { host_seen: 999 }));
        return ["r"];
      },
    };
    const { sweep } = setup(store, 1000);
    await sweep();
    expect((await inner.getRoom("r"))?.data.closed).toBeNull();
  });

  it("does not delete a room reopened after it was listed as old and closed", async () => {
    const inner = createMemoryStore([makeRoom("r", { closed: "admin", closed_at: 100 })]);
    let reopened = false;
    const store: RoomStore = {
      ...inner,
      async getRoom(key) {
        const row = await inner.getRoom(key);
        if (row && !reopened) {
          reopened = true;
          await inner.updateRoom("r", row.version, makeRoom("r", { closed: null, closed_at: null, host_seen: 1000 }));
        }
        return row;
      },
    };
    const { sweep } = setup(store, 1000);
    await sweep();
    const row = await inner.getRoom("r");
    expect(row).not.toBeNull();
    expect(row?.data.closed).toBeNull();
    expect(row?.data.host_seen).toBe(1000);
  });

  it("deletes rate-limit docs not touched for 40 seconds", async () => {
    const store = createMemoryStore();
    await store.addRateHit("old", 500);
    await store.addRateHit("recent", 990);
    const { sweep } = setup(store, 1000); // rate cutoff = 960
    await sweep();
    expect(await store.countRateHits("old", 0)).toBe(0);
    expect(await store.countRateHits("recent", 0)).toBe(1);
  });

  it("does no store work on a second call within 60 seconds", async () => {
    const inner = createMemoryStore([makeRoom("fresh", { host_seen: 1000 })]);
    let calls = 0;
    const store: RoomStore = {
      ...inner,
      async listExpiredHostKeys(cutoff) {
        calls += 1;
        return inner.listExpiredHostKeys(cutoff);
      },
      async listOldClosedKeys(cutoff) {
        calls += 1;
        return inner.listOldClosedKeys(cutoff);
      },
      async deleteRateHitsBefore(cutoff) {
        calls += 1;
        return inner.deleteRateHitsBefore(cutoff);
      },
    };
    const { sweep, setNow } = setup(store, 1000);
    await sweep();
    expect(calls).toBeGreaterThan(0);
    calls = 0;

    setNow(1059);
    await sweep();
    expect(calls).toBe(0);

    setNow(1060);
    await sweep();
    expect(calls).toBeGreaterThan(0);
  });

  it("swallows and logs store failures", async () => {
    const inner = createMemoryStore();
    const store: RoomStore = {
      ...inner,
      listExpiredHostKeys: async () => {
        throw new Error("store down");
      },
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { sweep } = setup(store, 1000);
    await expect(sweep()).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
  });
});
