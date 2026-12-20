import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Firestore } from "firebase-admin/firestore";
import { createFirebaseStore } from "../lib/firebase-store";
import { makeRoom } from "./fixtures";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

type Doc = Record<string, unknown>;

class FakeRef {
  constructor(
    public fs: FakeFirestore,
    public col: string,
    public id: string,
  ) {}
  get path() {
    return `${this.col}/${this.id}`;
  }
  async get() {
    const value = this.fs.data.get(this.path);
    return {
      exists: value !== undefined,
      data: () => (value === undefined ? undefined : structuredClone(value)),
    };
  }
  async set(value: Doc) {
    this.fs.data.set(this.path, structuredClone(value));
  }
  async delete() {
    this.fs.data.delete(this.path);
  }
}

class FakeQuery {
  private filters: Array<[string, number]> = [];
  private max = Infinity;
  constructor(
    private fs: FakeFirestore,
    private col: string,
  ) {}
  where(field: string, op: string, value: number) {
    if (op !== "<") throw new Error(`unsupported op ${op}`);
    const next = new FakeQuery(this.fs, this.col);
    next.filters = [...this.filters, [field, value]];
    next.max = this.max;
    return next;
  }
  limit(n: number) {
    const next = new FakeQuery(this.fs, this.col);
    next.filters = [...this.filters];
    next.max = n;
    return next;
  }
  async get() {
    const docs: Array<{ data: () => Doc; ref: FakeRef }> = [];
    for (const [path, value] of this.fs.data) {
      const [col, id] = path.split("/");
      if (col !== this.col) continue;
      const ok = this.filters.every(([field, bound]) => typeof value[field] === "number" && (value[field] as number) < bound);
      if (!ok) continue;
      if (docs.length >= this.max) break;
      docs.push({ data: () => structuredClone(value) as Doc, ref: new FakeRef(this.fs, this.col, id) });
    }
    return { docs };
  }
}

class FakeFirestore {
  data = new Map<string, Doc>();
  collection(name: string) {
    const fs = this;
    return {
      doc(id: string) {
        return new FakeRef(fs, name, id);
      },
      where(field: string, op: string, value: number) {
        return new FakeQuery(fs, name).where(field, op, value);
      },
    };
  }
  async runTransaction<T>(cb: (tx: { get(ref: FakeRef): Promise<Awaited<ReturnType<FakeRef["get"]>>>; set(ref: FakeRef, value: Doc): void; delete(ref: FakeRef): void }) => Promise<T>): Promise<T> {
    const pending: Array<{ ref: FakeRef; value?: Doc; del?: boolean }> = [];
    const tx = {
      get: (ref: FakeRef) => ref.get(),
      set: (ref: FakeRef, value: Doc) => {
        pending.push({ ref, value });
      },
      delete: (ref: FakeRef) => {
        pending.push({ ref, del: true });
      },
    };
    const result = await cb(tx);
    if (result === true) {
      for (const { ref, value, del } of pending) {
        if (del) ref.fs.data.delete(ref.path);
        else ref.fs.data.set(ref.path, structuredClone(value!));
      }
    } else if (pending.length) {
      throw new Error("transaction wrote but did not return true");
    }
    return result;
  }
}

function assertNoUndefined(value: unknown, path = "root"): void {
  if (value === undefined) throw new Error(`undefined at ${path}`);
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoUndefined(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(value)) assertNoUndefined(v, `${path}.${k}`);
}

const setup = () => {
  const fs = new FakeFirestore();
  const store = createFirebaseStore(fs as unknown as Firestore);
  return { fs, store };
};

describe("createFirebaseStore rooms", () => {
  it("stores the room under sha256(roomKey) with numeric mirrors", async () => {
    const { fs, store } = setup();
    const room = makeRoom("__party__", { host_seen: 1234 });
    expect(await store.insertRoom("__party__", room)).toBe(true);
    const path = `wm_rooms/${sha("__party__")}`;
    expect(fs.data.has(path)).toBe(true);
    expect(fs.data.has("wm_rooms/__party__")).toBe(false);
    const doc = fs.data.get(path)!;
    expect(doc.key).toBe("__party__");
    expect(doc.version).toBe(0);
    expect(doc.host_seen).toBe(1234);
    expect(doc.closed_at).toBeNull();
    expect((doc.data as Doc).key).toBe("__party__");
    assertNoUndefined(doc);
  });

  it("insertRoom returns false and keeps the existing document", async () => {
    const { fs, store } = setup();
    await store.insertRoom("a", makeRoom("a", { seq: 1 }));
    expect(await store.insertRoom("a", makeRoom("a", { seq: 2 }))).toBe(false);
    const doc = fs.data.get(`wm_rooms/${sha("a")}`)!;
    expect((doc.data as Doc).seq).toBe(1);
    expect(doc.version).toBe(0);
  });

  it("updateRoom checks version and bumps it", async () => {
    const { fs, store } = setup();
    await store.insertRoom("a", makeRoom("a", { seq: 1 }));
    expect(await store.updateRoom("a", 7, makeRoom("a", { seq: 50 }))).toBe(false);
    expect((fs.data.get(`wm_rooms/${sha("a")}`)!.data as Doc).seq).toBe(1);
    expect(await store.updateRoom("a", 0, makeRoom("a", { seq: 2, closed: "admin", closed_at: 1500 }))).toBe(true);
    const doc = fs.data.get(`wm_rooms/${sha("a")}`)!;
    expect(doc.version).toBe(1);
    expect((doc.data as Doc).seq).toBe(2);
    expect(doc.closed_at).toBe(1500);
    expect(doc.host_seen).toBe(1000);
    expect(await store.updateRoom("a", 0, makeRoom("a", { seq: 3 }))).toBe(false);
    expect(await store.updateRoom("missing", 0, makeRoom("missing"))).toBe(false);
    assertNoUndefined(doc);
  });

  it("getRoom returns a clone or null", async () => {
    const { store } = setup();
    expect(await store.getRoom("nope")).toBeNull();
    await store.insertRoom("a", makeRoom("a"));
    const row = await store.getRoom("a");
    expect(row?.version).toBe(0);
    row!.data.seq = 77;
    expect((await store.getRoom("a"))?.data.seq).toBe(0);
  });

  it("deletes rooms", async () => {
    const { fs, store } = setup();
    await store.insertRoom("a", makeRoom("a"));
    await store.deleteRoom("a");
    expect(fs.data.has(`wm_rooms/${sha("a")}`)).toBe(false);
  });

  it("deletes a room only when its version and closure still match", async () => {
    const { fs, store } = setup();
    await store.insertRoom("a", makeRoom("a", { closed: "admin", closed_at: 100 }));
    expect(await store.deleteRoomIfVersion("a", 1, 200)).toBe(false);
    expect(await store.deleteRoomIfVersion("a", 0, 100)).toBe(false);
    expect(fs.data.has(`wm_rooms/${sha("a")}`)).toBe(true);
    expect(await store.deleteRoomIfVersion("a", 0, 200)).toBe(true);
    expect(fs.data.has(`wm_rooms/${sha("a")}`)).toBe(false);
    expect(await store.deleteRoomIfVersion("a", 0, 200)).toBe(false);
  });

  it("lists expired open host keys and old closed keys", async () => {
    const { store } = setup();
    await store.insertRoom("old-open", makeRoom("old-open", { host_seen: 100 }));
    await store.insertRoom("fresh-open", makeRoom("fresh-open", { host_seen: 500 }));
    await store.insertRoom("old-closed", makeRoom("old-closed", { host_seen: 100, closed: "timeout", closed_at: 150 }));
    expect((await store.listExpiredHostKeys(300)).sort()).toEqual(["old-open"]);
    expect((await store.listOldClosedKeys(300)).sort()).toEqual(["old-closed"]);
  });

  it("caps expired host queries at 100 documents", async () => {
    const { store } = setup();
    for (let i = 0; i < 101; i++) {
      await store.insertRoom(`r${i}`, makeRoom(`r${i}`, { host_seen: 100 }));
    }
    const keys = await store.listExpiredHostKeys(300);
    expect(keys).toHaveLength(100);
  });
});

describe("createFirebaseStore rate limits", () => {
  it("adds hits, prunes old ones, counts since, and deletes old docs", async () => {
    const { fs, store } = setup();
    expect(await store.countRateHits("join|x", 0)).toBe(0);
    await store.addRateHit("join|x", 100);
    await store.addRateHit("join|x", 110);
    const path = `wm_rate_limits/${sha("join|x")}`;
    let doc = fs.data.get(path)!;
    expect(doc.tag).toBe("join|x");
    expect(doc.hits).toEqual([100, 110]);
    expect(doc.updated_at).toBe(110);
    assertNoUndefined(doc);

    expect(await store.countRateHits("join|x", 100)).toBe(1);
    expect(await store.countRateHits("join|x", 90)).toBe(2);

    // 150 - 40 = 110: hits <= 110 are pruned
    await store.addRateHit("join|x", 150);
    doc = fs.data.get(path)!;
    expect(doc.hits).toEqual([150]);
    expect(doc.updated_at).toBe(150);

    await store.addRateHit("other", 300);
    await store.deleteRateHitsBefore(200);
    expect(fs.data.has(path)).toBe(false);
    expect(fs.data.has(`wm_rate_limits/${sha("other")}`)).toBe(true);
    assertNoUndefined(fs.data.get(`wm_rate_limits/${sha("other")}`));
  });

  it("records hits atomically up to the limit", async () => {
    const { store } = setup();
    const results: boolean[] = [];
    for (let i = 0; i < 6; i++) results.push(await store.recordRateHit("tag", 1000 + i, 1000 - 40, 5));
    expect(results).toEqual([true, true, true, true, true, false]);
    expect(await store.countRateHits("tag", 1000 - 40)).toBe(5);
    // Outside the window the hits are pruned and the tag is accepted again.
    expect(await store.recordRateHit("tag", 1100, 1100 - 40, 5)).toBe(true);
  });

  it("rechecks updated_at before deleting old rate docs", async () => {
    const { fs, store } = setup();
    await store.addRateHit("join|x", 100);
    const path = `wm_rate_limits/${sha("join|x")}`;
    const wrapped = {
      collection(name: string) {
        const real = fs.collection(name);
        return {
          doc: real.doc.bind(real),
          where(field: string, op: string, value: number) {
            const wrap = (q: ReturnType<typeof real.where>): { get(): Promise<Awaited<ReturnType<typeof q.get>>> } => ({
              async get() {
                const snap = await q.get();
                // Simulate a concurrent failure landing after the sweep's query.
                const current = fs.data.get(path);
                if (current) fs.data.set(path, { ...current, updated_at: 500 });
                return snap;
              },
            });
            return { limit: (n: number) => wrap(real.where(field, op, value).limit(n)) };
          },
        };
      },
      runTransaction: fs.runTransaction.bind(fs),
    };
    const wrappedStore = createFirebaseStore(wrapped as unknown as Firestore);
    await wrappedStore.deleteRateHitsBefore(200);
    expect(fs.data.has(path)).toBe(true);
    expect(fs.data.get(path)!.updated_at).toBe(500);
  });
});
