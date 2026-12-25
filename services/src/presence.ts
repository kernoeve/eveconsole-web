// The app says it is running, so the admin tool can show who is online and who has not been seen in
// a year. Other characters are never told.

import { isoIn, nowIso } from "./db";
import type { Bindings } from "./env";

export const presenceSeconds = (env: Bindings): number => Math.max(60, Number(env.PRESENCE_SECONDS) || 600);

/** Seen within two and a half intervals: one missed call is a slow network, not a closed app. */
export const onlineSince = (env: Bindings): string => isoIn(-presenceSeconds(env) * 2500);

/**
 * ⚠️ One row written per character per interval at most, however many clients share the sign-in or
 * however often one calls: rows written are metered. The app is told the interval in every answer,
 * so it can be raised here without a release.
 */
export async function seen(env: Bindings, characterId: number, version: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE characters SET last_seen = ?2, app_version = ?3
     WHERE character_id = ?1 AND (last_seen IS NULL OR last_seen < ?4 OR app_version IS NOT ?3)`,
  ).bind(characterId, nowIso(), version, isoIn(-presenceSeconds(env) * 800)).run();
}
