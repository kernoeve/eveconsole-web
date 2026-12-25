// Times, page cursors, and the figures every answer about a character's images is built from. The
// tables themselves are in migrations/.
//
// ⚠️ D1 meters rows WRITTEN per account per day, and the store sites on the same account share the
// allowance. Everything here writes as little as it can: a key's last-used time at most once a day,
// when a character was last seen at most once per presence interval, and nothing at all on a read.

export const nowIso = (): string => new Date().toISOString();
export const dayOf = (iso: string): string => iso.slice(0, 10);
export const isoIn = (ms: number): string => new Date(Date.now() + ms).toISOString();

/** Where the next page starts: the last row's time and id. */
export const encodeCursor = (at: string, id: string | number): string => btoa(`${encodeURIComponent(at)}|${id}`);

export function decodeCursor(cursor: string | null | undefined): [string | null, string | null] {
  if (!cursor) return [null, null];
  try {
    const [at, id] = atob(cursor).split("|");
    // An empty first half counts: a character banned before ever signing in has no name to sort by.
    return id ? [decodeURIComponent(at), id] : [null, null];
  } catch {
    return [null, null];
  }
}

export interface Usage {
  storedBytes: number;
  activeImages: number;
  uploadsToday: number;
}

/** What a character holds now, and has uploaded today. An image past its expiry no longer counts,
 *  whether or not the daily purge has reached it yet. */
export async function usage(db: D1Database, characterId: number, now = nowIso()): Promise<Usage> {
  const [held, today] = await db.batch<{ bytes?: number; images?: number; count?: number }>([
    db.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS images FROM images WHERE character_id = ?1 AND expires_at > ?2`)
      .bind(characterId, now),
    db.prepare(`SELECT count FROM upload_days WHERE character_id = ?1 AND day = ?2`).bind(characterId, dayOf(now)),
  ]);
  return {
    storedBytes: held.results[0]?.bytes ?? 0,
    activeImages: held.results[0]?.images ?? 0,
    uploadsToday: today.results[0]?.count ?? 0,
  };
}

/** Counts one more of something today, or says the day's limit is reached. One conditional
 *  statement, so two at once cannot both slip past. */
export async function countToday(db: D1Database, characterId: number, what: string, most: number): Promise<boolean> {
  const counted = await db.prepare(
    `INSERT INTO post_days (character_id, day, what, count) SELECT ?1, ?2, ?3, 1 WHERE ?4 > 0
     ON CONFLICT (character_id, day, what) DO UPDATE SET count = count + 1 WHERE count < ?4`,
  ).bind(characterId, dayOf(nowIso()), what, most).run();
  return counted.meta.changes > 0;
}
