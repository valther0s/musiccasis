import { describe, expect, it } from "vitest";
import { createMemoryStore } from "../lib/store";
import { makeRoom } from "./fixtures";

describe("createMemoryStore", () => {
  it("inserts once and returns false for duplicates", async () => {
    const store = createMemoryStore();
    expect(await store.insertRoom("a", makeRoom("a"))).toBe(true);
    expect(await store.insertRoom("a", makeRoom("a", { seq: 9 }))).toBe(false);
    const row = await store.getRoom("a");
    expect(row?.version).toBe(0);
    expect(row?.data.seq).toBe(0);
  });

  it("clones on read and write", async () => {
    const store = createMemoryStore();
    const room = makeRoom("a");
    await store.insertRoom("a", room);
    room.seq = 99;
    const row = await store.getRoom("a");
    expect(row?.data.seq).toBe(0);
    row!.data.seq = 42;
    expect((await store.getRoom("a"))?.data.seq).toBe(0);
  });

  it("seeds from initial rooms", async () => {
    const store = createMemoryStore([makeRoom("seeded", { seq: 3 })]);
    const row = await store.getRoom("seeded");
    expect(row?.data.seq).toBe(3);
    expect(row?.version).toBe(0);
  });

  it("updates only with the expected version", async () => {
    const store = createMemoryStore();
    await store.insertRoom("a", makeRoom("a"));
    expect(await store.updateRoom("a", 5, makeRoom("a", { seq: 1 }))).toBe(false);
    expect((await store.getRoom("a"))?.data.seq).toBe(0);
    expect(await store.updateRoom("a", 0, makeRoom("a", { seq: 1 }))).toBe(true);
    const row = await store.getRoom("a");
    expect(row?.version).toBe(1);
    expect(row?.data.seq).toBe(1);
    expect(await store.updateRoom("a", 0, makeRoom("a", { seq: 2 }))).toBe(false);
    expect(await store.updateRoom("missing", 0, makeRoom("missing"))).toBe(false);
  });

  it("deletes rooms", async () => {
    const store = createMemoryStore([makeRoom("a")]);
    await store.deleteRoom("a");
    expect(await store.getRoom("a")).toBeNull();
  });

  it("lists expired open host keys and old closed keys", async () => {
    const store = createMemoryStore([
      makeRoom("old-open", { host_seen: 100 }),
      makeRoom("fresh-open", { host_seen: 500 }),
      makeRoom("old-closed", { host_seen: 100, closed: "timeout", closed_at: 150 }),
      makeRoom("recent-closed", { host_seen: 100, closed: "admin", closed_at: 500 }),
    ]);
    expect((await store.listExpiredHostKeys(300)).sort()).toEqual(["old-open"]);
    expect((await store.listOldClosedKeys(300)).sort()).toEqual(["old-closed"]);
  });

  it("tracks rate hits in a sliding window", async () => {
    const store = createMemoryStore();
    expect(await store.countRateHits("t", 0)).toBe(0);
    await store.addRateHit("t", 100);
    await store.addRateHit("t", 110);
    expect(await store.countRateHits("t", 100)).toBe(1);
    expect(await store.countRateHits("t", 90)).toBe(2);
    // 145 - 40 = 105, so the hit at 100 is pruned
    await store.addRateHit("t", 145);
    expect(await store.countRateHits("t", 0)).toBe(2);
    expect(await store.countRateHits("t", 110)).toBe(1);
  });

  it("prunes rate hits before cutoff", async () => {
    const store = createMemoryStore();
    await store.addRateHit("old", 100);
    await store.addRateHit("new", 200);
    await store.deleteRateHitsBefore(150);
    expect(await store.countRateHits("old", 0)).toBe(0);
    expect(await store.countRateHits("new", 0)).toBe(1);
  });
});
