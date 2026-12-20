import { RATE_WINDOW } from "./auth";
import type { Room } from "./types";

export interface RoomRow {
  data: Room;
  version: number;
}

export interface RoomStore {
  getRoom(key: string): Promise<RoomRow | null>;
  insertRoom(key: string, data: Room): Promise<boolean>;
  updateRoom(key: string, expectedVersion: number, data: Room): Promise<boolean>;
  deleteRoom(key: string): Promise<void>;
  listExpiredHostKeys(cutoff: number): Promise<string[]>;
  listOldClosedKeys(cutoff: number): Promise<string[]>;
  countRateHits(tag: string, since: number): Promise<number>;
  addRateHit(tag: string, at: number): Promise<void>;
  deleteRateHitsBefore(cutoff: number): Promise<void>;
}

export function createMemoryStore(initial: Room[] = []): RoomStore {
  const rooms = new Map<string, RoomRow>();
  for (const room of initial) {
    rooms.set(room.key, { data: structuredClone(room), version: 0 });
  }
  const rates = new Map<string, { hits: number[]; updated_at: number }>();

  return {
    async getRoom(key) {
      const row = rooms.get(key);
      return row ? { data: structuredClone(row.data), version: row.version } : null;
    },
    async insertRoom(key, data) {
      if (rooms.has(key)) return false;
      rooms.set(key, { data: structuredClone(data), version: 0 });
      return true;
    },
    async updateRoom(key, expectedVersion, data) {
      const row = rooms.get(key);
      if (!row || row.version !== expectedVersion) return false;
      rooms.set(key, { data: structuredClone(data), version: expectedVersion + 1 });
      return true;
    },
    async deleteRoom(key) {
      rooms.delete(key);
    },
    async listExpiredHostKeys(cutoff) {
      return [...rooms.values()]
        .filter((row) => row.data.closed_at === null && row.data.host_seen < cutoff)
        .map((row) => row.data.key);
    },
    async listOldClosedKeys(cutoff) {
      return [...rooms.values()]
        .filter((row) => row.data.closed_at !== null && row.data.closed_at < cutoff)
        .map((row) => row.data.key);
    },
    async countRateHits(tag, since) {
      return (rates.get(tag)?.hits ?? []).filter((t) => t > since).length;
    },
    async addRateHit(tag, at) {
      const existing = rates.get(tag)?.hits ?? [];
      const hits = existing.filter((t) => t > at - RATE_WINDOW);
      hits.push(at);
      rates.set(tag, { hits, updated_at: at });
    },
    async deleteRateHitsBefore(cutoff) {
      for (const [tag, value] of rates) {
        if (value.updated_at < cutoff) rates.delete(tag);
      }
    },
  };
}
