import { RATE_WINDOW } from "./auth";
import { HOST_TIMEOUT, ROOM_TTL_AFTER_CLOSE, closeRoom, transactRoom, type Deps } from "./rooms";

export function createSweeper(
  deps: Pick<Deps, "store" | "now">,
  opts: { minIntervalSec?: number } = {},
): () => Promise<void> {
  const minInterval = opts.minIntervalSec ?? 60;
  let lastRun = -Infinity;

  return async () => {
    const now = deps.now();
    if (now - lastRun < minInterval) return;
    lastRun = now;

    try {
      const expired = await deps.store.listExpiredHostKeys(now - HOST_TIMEOUT);
      for (const key of expired) {
        try {
          await transactRoom(deps, key, (row) => {
            if (!row || row.data.closed_at !== null || !(row.data.host_seen < now - HOST_TIMEOUT)) {
              return { write: false, result: null };
            }
            const room = row.data;
            closeRoom(room, "timeout", now);
            return { write: true, room, result: null };
          });
        } catch (err) {
          console.error("watermusic sweep: closing room failed", key, err);
        }
      }
    } catch (err) {
      console.error("watermusic sweep: listing expired rooms failed", err);
    }

    try {
      const cutoff = now - ROOM_TTL_AFTER_CLOSE;
      const old = await deps.store.listOldClosedKeys(cutoff);
      for (const key of old) {
        const row = await deps.store.getRoom(key);
        if (row && row.data.closed_at !== null && row.data.closed_at < cutoff) {
          await deps.store.deleteRoomIfVersion(key, row.version, cutoff);
        }
      }
    } catch (err) {
      console.error("watermusic sweep: deleting closed rooms failed", err);
    }

    try {
      await deps.store.deleteRateHitsBefore(now - RATE_WINDOW);
    } catch (err) {
      console.error("watermusic sweep: deleting rate limits failed", err);
    }
  };
}
