import { createHash } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { RATE_WINDOW } from "./auth";
import type { RoomStore } from "./store";
import type { Room } from "./types";

const ROOMS = "wm_rooms";
const RATE_LIMITS = "wm_rate_limits";

function docId(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

interface RoomDoc {
  key: string;
  data: Room;
  version: number;
  host_seen: number;
  closed_at: number | null;
}

interface RateDoc {
  tag: string;
  hits: number[];
  updated_at: number;
}

function roomDoc(key: string, data: Room, version: number): RoomDoc {
  return { key, data, version, host_seen: data.host_seen, closed_at: data.closed_at };
}

export function createFirebaseStore(db: Firestore): RoomStore {
  const rooms = () => db.collection(ROOMS);
  const rates = () => db.collection(RATE_LIMITS);

  return {
    async getRoom(key) {
      const snap = await rooms().doc(docId(key)).get();
      if (!snap.exists) return null;
      const value = snap.data() as RoomDoc;
      return { data: structuredClone(value.data), version: value.version };
    },

    async insertRoom(key, data) {
      const ref = rooms().doc(docId(key));
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) return false;
        tx.set(ref, roomDoc(key, data, 0));
        return true;
      });
    },

    async updateRoom(key, expectedVersion, data) {
      const ref = rooms().doc(docId(key));
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return false;
        const value = snap.data() as RoomDoc;
        if (value.version !== expectedVersion) return false;
        tx.set(ref, roomDoc(key, data, expectedVersion + 1));
        return true;
      });
    },

    async deleteRoom(key) {
      await rooms().doc(docId(key)).delete();
    },

    async deleteRoomIfVersion(key, expectedVersion, closedBefore) {
      const ref = rooms().doc(docId(key));
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return false;
        const value = snap.data() as RoomDoc;
        if (
          value.version !== expectedVersion ||
          value.closed_at === null ||
          value.closed_at >= closedBefore
        ) {
          return false;
        }
        tx.delete(ref);
        return true;
      });
    },

    async listExpiredHostKeys(cutoff) {
      const snap = await rooms().where("host_seen", "<", cutoff).limit(100).get();
      return snap.docs
        .map((doc) => doc.data() as RoomDoc)
        .filter((value) => value.closed_at == null)
        .map((value) => value.key);
    },

    async listOldClosedKeys(cutoff) {
      const snap = await rooms().where("closed_at", "<", cutoff).limit(100).get();
      return snap.docs.map((doc) => (doc.data() as RoomDoc).key);
    },

    async countRateHits(tag, since) {
      const snap = await rates().doc(docId(tag)).get();
      if (!snap.exists) return 0;
      const value = snap.data() as RateDoc;
      return (value.hits ?? []).filter((t) => t > since).length;
    },

    async addRateHit(tag, at) {
      const ref = rates().doc(docId(tag));
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const existing = snap.exists ? ((snap.data() as RateDoc).hits ?? []) : [];
        const hits = existing.filter((t) => t > at - RATE_WINDOW);
        hits.push(at);
        const doc: RateDoc = { tag, hits, updated_at: at };
        tx.set(ref, doc);
        return true;
      });
    },

    async recordRateHit(tag, at, since, limit) {
      const ref = rates().doc(docId(tag));
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const existing = snap.exists ? ((snap.data() as RateDoc).hits ?? []) : [];
        if (existing.filter((t) => t > since).length >= limit) return false;
        const hits = existing.filter((t) => t > at - RATE_WINDOW);
        hits.push(at);
        const doc: RateDoc = { tag, hits, updated_at: at };
        tx.set(ref, doc);
        return true;
      });
    },

    async deleteRateHitsBefore(cutoff) {
      const snap = await rates().where("updated_at", "<", cutoff).limit(100).get();
      for (const doc of snap.docs) {
        const ref = doc.ref;
        await db.runTransaction(async (tx) => {
          const current = await tx.get(ref);
          if (!current.exists) return false;
          if ((current.data() as RateDoc).updated_at >= cutoff) return false;
          tx.delete(ref);
          return true;
        });
      }
    },
  };
}
