// Comments and shared documents. One table holds every type, so removing, reporting and banning are
// written once, and a new type is a rule in text.ts rather than another set of tables.
//
// Removed is a mark, not a delete: a report is still open when its author takes the text down. The
// daily job deletes for good what an author removed 30 days ago.

import { randomHex } from "./crypto";
import { decodeCursor, encodeCursor, isoIn, nowIso } from "./db";
import type { Subject } from "./text";

export type ContentType = "comment" | "article" | "fit" | "layout";
export type RemovedBy = "author" | "admin" | "ban";

export interface ContentRow {
  id: string;
  type: ContentType;
  character_id: number;
  name: string;
  title: string;
  body: string;
  tags: string;
  subjects: string;
  version: number;
  created_at: string;
  updated_at: string;
  removed_at: string | null;
  removed_by: RemovedBy | null;
  removed_reason: string | null;
}

const COLUMNS = `t.id, t.type, t.character_id, c.name, t.title, t.body, t.tags, t.subjects, t.version, t.created_at, t.updated_at,
  t.removed_at, t.removed_by, t.removed_reason`;
const FROM = `FROM content t JOIN characters c ON c.character_id = t.character_id`;

/** A comment as the app is given it. */
export const shownComment = (r: ContentRow, reader: number) => ({
  id: r.id,
  subject: (JSON.parse(r.subjects) as Subject[])[0],
  author: { id: r.character_id, name: r.name },
  body: r.body,
  createdAt: r.created_at,
  editedAt: r.version > 1 ? r.updated_at : null,
  version: r.version,
  mine: r.character_id === reader,
});

/** A document in a list: everything but its text, of which an article shows its start. */
export const shownListed = (r: ContentRow, reader: number) => ({
  id: r.id,
  type: r.type,
  title: r.title,
  excerpt: r.type === "article" ? r.body.slice(0, 300) : "",
  tags: JSON.parse(r.tags) as string[],
  subjects: JSON.parse(r.subjects) as Subject[],
  author: { id: r.character_id, name: r.name },
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  version: r.version,
  mine: r.character_id === reader,
});

export const shownDocument = (r: ContentRow, reader: number) => ({ ...shownListed(r, reader), body: r.body });

export interface NewContent {
  type: ContentType;
  title: string;
  body: string;
  tags: string[];
  subjects: Subject[];
}

export async function addContent(db: D1Database, characterId: number, item: NewContent): Promise<string> {
  const id = randomHex(16);
  const now = nowIso();
  await db.batch([
    db.prepare(`INSERT INTO content (id, type, character_id, title, body, tags, subjects, created_at, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`)
      .bind(id, item.type, characterId, item.title, item.body, JSON.stringify(item.tags), JSON.stringify(item.subjects), now),
    ...linksOf(db, id, item.type, item.subjects),
  ]);
  return id;
}

const linksOf = (db: D1Database, id: string, type: string, subjects: Subject[]) => subjects.map((s) =>
  db.prepare(`INSERT INTO content_subjects (kind, subject_id, content_id, type) VALUES (?1, ?2, ?3, ?4)`).bind(s.kind, s.id, id, type));

export const findContent = (db: D1Database, id: string): Promise<ContentRow | null> =>
  db.prepare(`SELECT ${COLUMNS} ${FROM} WHERE t.id = ?1`).bind(id).first<ContentRow>();

/** A piece readers may see: there, and not removed. */
export async function liveContent(db: D1Database, id: string): Promise<ContentRow | null> {
  const row = await findContent(db, id);
  return row && !row.removed_at ? row : null;
}

/**
 * Replaces a piece's text, keeping what was there.
 *
 * ⚠️ The version is in the WHERE and the old text is kept by the same batch: two edits at once
 * cannot both win, and the one that loses is told rather than silently overwriting the other.
 */
export async function editContent(
  db: D1Database, was: ContentRow, next: { title: string; body: string; tags: string[]; subjects: Subject[] },
): Promise<boolean> {
  const now = nowIso();
  const [, updated] = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO content_versions (content_id, version, title, body, replaced_at)
                SELECT id, version, title, body, ?3 FROM content WHERE id = ?1 AND version = ?2 AND removed_at IS NULL`)
      .bind(was.id, was.version, now),
    db.prepare(`UPDATE content SET title = ?3, body = ?4, tags = ?5, subjects = ?6, version = version + 1, updated_at = ?7
                WHERE id = ?1 AND version = ?2 AND removed_at IS NULL`)
      .bind(was.id, was.version, next.title, next.body, JSON.stringify(next.tags), JSON.stringify(next.subjects), now),
  ]);
  if (updated.meta.changes === 0) return false;

  if (JSON.stringify(next.subjects) !== was.subjects) {
    await db.batch([
      db.prepare(`DELETE FROM content_subjects WHERE content_id = ?1`).bind(was.id),
      ...linksOf(db, was.id, was.type, next.subjects),
    ]);
  }
  return true;
}

export async function removeContent(db: D1Database, id: string, by: RemovedBy, reason = ""): Promise<boolean> {
  const [removed] = await db.batch([
    db.prepare(`UPDATE content SET removed_at = ?2, removed_by = ?3, removed_reason = ?4 WHERE id = ?1 AND removed_at IS NULL`)
      .bind(id, nowIso(), by, reason),
    db.prepare(`UPDATE content_subjects SET live = 0 WHERE content_id = ?1 AND live = 1`).bind(id),
  ]);
  return removed.meta.changes > 0;
}

/** Everything a character has up, in one go: their own "delete it all", and a ban. */
export async function removeAllOf(db: D1Database, characterId: number, by: RemovedBy, reason = ""): Promise<number> {
  const [, removed] = await db.batch([
    db.prepare(`UPDATE content_subjects SET live = 0 WHERE live = 1 AND content_id IN
                (SELECT id FROM content WHERE character_id = ?1 AND removed_at IS NULL)`).bind(characterId),
    db.prepare(`UPDATE content SET removed_at = ?2, removed_by = ?3, removed_reason = ?4 WHERE character_id = ?1 AND removed_at IS NULL`)
      .bind(characterId, nowIso(), by, reason),
  ]);
  return removed.meta.changes;
}

/** Puts back what an admin or a ban removed. What its author removed stays removed. */
export async function restoreContent(db: D1Database, id: string): Promise<boolean> {
  const [, restored] = await db.batch([
    db.prepare(`UPDATE content_subjects SET live = 1 WHERE content_id = ?1 AND EXISTS
                (SELECT 1 FROM content WHERE id = ?1 AND removed_by IN ('admin', 'ban'))`).bind(id),
    db.prepare(`UPDATE content SET removed_at = NULL, removed_by = NULL, removed_reason = NULL
                WHERE id = ?1 AND removed_by IN ('admin', 'ban')`).bind(id),
  ]);
  return restored.meta.changes > 0;
}

export async function restoreBanned(db: D1Database, characterId: number): Promise<number> {
  const [, restored] = await db.batch([
    db.prepare(`UPDATE content_subjects SET live = 1 WHERE content_id IN
                (SELECT id FROM content WHERE character_id = ?1 AND removed_by = 'ban')`).bind(characterId),
    db.prepare(`UPDATE content SET removed_at = NULL, removed_by = NULL, removed_reason = NULL
                WHERE character_id = ?1 AND removed_by = 'ban'`).bind(characterId),
  ]);
  return restored.meta.changes;
}

/** Puts back the posts of everybody whose ban has run its time, and forgets the ban. */
export async function endBans(db: D1Database): Promise<number> {
  const now = nowIso();
  const over = await db.prepare(`SELECT character_id, banned_until FROM characters WHERE banned_until <= ?1 LIMIT 100`)
    .bind(now).all<{ character_id: number; banned_until: string }>();
  for (const { character_id: id, banned_until: until } of over.results) {
    const restored = await restoreBanned(db, id);
    await db.batch([
      // Only the ban that was over: one made since stands.
      db.prepare(`UPDATE characters SET banned_at = NULL, ban_reason = NULL, banned_until = NULL WHERE character_id = ?1 AND banned_until = ?2`).bind(id, until),
      db.prepare(`INSERT INTO admin_log (at, action, character_id, detail) VALUES (?1, 'ban-ended', ?2, ?3)`).bind(now, id, `${restored} posts put back`),
    ]);
  }
  return over.results.length;
}

/** SQL for "this column has these words in it", letter case aside. */
export const holds = (column: string, words: string): string => `instr(lower(${column}), lower(${words})) > 0`;

export interface Page { rows: ContentRow[]; nextCursor: string | null }

function pageOf(rows: ContentRow[], limit: number): Page {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { rows: page, nextCursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
}

/** The comments on one subject, newest first. */
export async function commentsOn(db: D1Database, subject: Subject, limit: number, cursor?: string): Promise<Page> {
  const [at, id] = decodeCursor(cursor);
  const rows = await db.prepare(
    `SELECT ${COLUMNS} FROM content_subjects s JOIN content t ON t.id = s.content_id JOIN characters c ON c.character_id = t.character_id
     WHERE s.kind = ?1 AND s.subject_id = ?2 AND s.type = 'comment' AND s.live = 1 AND t.removed_at IS NULL
       AND (?3 IS NULL OR (t.created_at, t.id) < (?3, ?4))
     ORDER BY t.created_at DESC, t.id DESC LIMIT ?5`,
  ).bind(subject.kind, subject.id, at, id, limit + 1).all<ContentRow>();
  return pageOf(rows.results, limit);
}

export interface ContentFilter {
  types: ContentType[];
  subject?: Subject | null;
  authorId?: number | null;
  tag?: string | null;
  text?: string | null;
  /** What to list by whether it is up: readers only ever see live. */
  state?: "live" | "removed" | "all";
}

/** Content newest first, by what it is about, who wrote it, its tags or its title. */
export async function listContent(db: D1Database, filter: ContentFilter, limit: number, cursor?: string): Promise<Page> {
  const values: (string | number | null)[] = [];
  const bind = (v: string | number | null) => `?${values.push(v)}`;
  const where: string[] = [`t.type IN (${filter.types.map(bind).join(", ")})`];

  const state = filter.state ?? "live";
  if (state !== "all") where.push(state === "live" ? "t.removed_at IS NULL" : "t.removed_at IS NOT NULL");
  if (filter.authorId) where.push(`t.character_id = ${bind(filter.authorId)}`);
  if (filter.subject)
    where.push(`t.id IN (SELECT content_id FROM content_subjects WHERE kind = ${bind(filter.subject.kind)} AND subject_id = ${bind(filter.subject.id)})`);
  if (filter.tag) where.push(`EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value = ${bind(filter.tag.toLowerCase())})`);
  if (filter.text) {
    // ⚠️ Not LIKE: D1 fails on a pattern over 50 bytes, which is a dozen characters of some languages.
    const words = bind(filter.text);
    where.push(state === "live" ? holds("t.title", words) : `(${holds("t.title", words)} OR ${holds("t.body", words)})`);
  }
  const [at, id] = decodeCursor(cursor);
  if (at) where.push(`(t.created_at, t.id) < (${bind(at)}, ${bind(id)})`);

  const rows = await db.prepare(
    `SELECT ${COLUMNS} ${FROM} WHERE ${where.join(" AND ")} ORDER BY t.created_at DESC, t.id DESC LIMIT ${bind(limit + 1)}`,
  ).bind(...values).all<ContentRow>();
  return pageOf(rows.results, limit);
}

export interface SubjectCount { id: number; comments: number; documents: number }

/** Every subject of a kind that has anything, so a list can mark its rows with one call. */
export async function subjectCounts(db: D1Database, kind: string): Promise<SubjectCount[]> {
  const rows = await db.prepare(
    `SELECT subject_id AS id, SUM(type = 'comment') AS comments, SUM(type <> 'comment') AS documents
     FROM content_subjects WHERE kind = ?1 AND live = 1 GROUP BY subject_id`,
  ).bind(kind).all<SubjectCount>();
  return rows.results;
}

export async function countsFor(db: D1Database, subject: Subject): Promise<SubjectCount> {
  const row = await db.prepare(
    `SELECT COALESCE(SUM(type = 'comment'), 0) AS comments, COALESCE(SUM(type <> 'comment'), 0) AS documents
     FROM content_subjects WHERE kind = ?1 AND subject_id = ?2 AND live = 1`,
  ).bind(subject.kind, subject.id).first<{ comments: number; documents: number }>();
  return { id: subject.id, comments: row?.comments ?? 0, documents: row?.documents ?? 0 };
}

const KEEP_REMOVED_MS = 30 * 86_400_000;

/** Deletes for good what its author removed 30 days ago, unless a report about it is still open.
 *  What an admin or a ban removed stays, as the record of why. */
export async function purgeRemoved(db: D1Database, before = isoIn(-KEEP_REMOVED_MS)): Promise<number> {
  let purged = 0;
  for (let page = 0; page < 50; page++) {
    const rows = await db.prepare(
      `SELECT id FROM content WHERE removed_by = 'author' AND removed_at < ?1
         AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.content_id = content.id AND r.state = 'open') LIMIT 100`,
    ).bind(before).all<{ id: string }>();
    if (rows.results.length === 0) break;
    const ids = JSON.stringify(rows.results.map((r) => r.id));
    await db.batch(["content_subjects", "content_versions", "reports"].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE content_id IN (SELECT value FROM json_each(?1))`).bind(ids)));
    await db.prepare(`DELETE FROM content WHERE id IN (SELECT value FROM json_each(?1))`).bind(ids).run();
    purged += rows.results.length;
  }
  await db.prepare(`DELETE FROM post_days WHERE day < ?1`).bind(nowIso().slice(0, 10)).run();
  return purged;
}
