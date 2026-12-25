// Reports: a reader says something is wrong with a piece, and it waits in the admin tool's queue
// until somebody decides. A report removes nothing by itself, or a few characters could silence
// anyone.

import { nowIso } from "./db";

export const REPORT_REASONS = ["spam", "abuse", "personal_info", "scam", "wrong", "other"] as const;
export type ReportReason = typeof REPORT_REASONS[number];

/**
 * One report per reader per piece. Reporting again changes nothing while it waits, and after a
 * decision only counts if the text has been edited since the version they reported.
 */
export async function addReport(
  db: D1Database, contentId: string, version: number, reporterId: number, reason: ReportReason, note: string,
): Promise<void> {
  await db.prepare(
    `INSERT INTO reports (content_id, reporter_id, content_version, reason, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (content_id, reporter_id) DO UPDATE SET
       content_version = excluded.content_version, reason = excluded.reason, note = excluded.note,
       created_at = excluded.created_at, state = 'open', decided_at = NULL
     WHERE excluded.content_version > reports.content_version`,
  ).bind(contentId, reporterId, version, reason, note, nowIso()).run();
}

/** Closes every open report about a piece with one decision. */
export async function decideReports(db: D1Database, contentId: string, state: "dismissed" | "upheld"): Promise<number> {
  const decided = await db.prepare(`UPDATE reports SET state = ?2, decided_at = ?3 WHERE content_id = ?1 AND state = 'open'`)
    .bind(contentId, state, nowIso()).run();
  return decided.meta.changes;
}

export interface ReportRow {
  content_id: string;
  reporter_id: number;
  name: string;
  content_version: number;
  reason: string;
  note: string;
  created_at: string;
  state: string;
  decided_at: string | null;
}

export async function reportsAbout(db: D1Database, contentIds: string[]): Promise<ReportRow[]> {
  const rows = await db.prepare(
    `SELECT r.*, c.name FROM reports r JOIN characters c ON c.character_id = r.reporter_id
     WHERE r.content_id IN (SELECT value FROM json_each(?1)) ORDER BY r.created_at`,
  ).bind(JSON.stringify(contentIds)).all<ReportRow>();
  return rows.results;
}

/** The pieces with a report waiting, the one that has waited longest first. */
export async function openReports(db: D1Database, limit: number): Promise<{ id: string; reports: number }[]> {
  const rows = await db.prepare(
    `SELECT content_id AS id, COUNT(*) AS reports FROM reports WHERE state = 'open' GROUP BY content_id ORDER BY MIN(created_at) LIMIT ?1`,
  ).bind(limit).all<{ id: string; reports: number }>();
  return rows.results;
}
