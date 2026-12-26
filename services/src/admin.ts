// The calls behind the admin tool: who has signed in, what they have posted, what has been
// reported, and the decisions about it. Every change is written to admin_log.

import { Hono } from "hono";
import { timingSafeEqual } from "./crypto";
import { findContent, holds, listContent, removeAllOf, removeContent, restoreBanned, restoreContent, type ContentRow, type ContentType } from "./content";
import { decodeCursor, encodeCursor, nowIso, usage } from "./db";
import type { AppEnv, Bindings } from "./env";
import { fail, pageSize, readJson } from "./http";
import { banImages, imageUrl, listImages, ownerOf, takeDown } from "./images";
import { onlineSince } from "./presence";
import { decideReports, openReports, reportsAbout, type ReportRow } from "./reports";

export const admin = new Hono<AppEnv>();

// ⚠️ Without the token these answer as if they did not exist.
admin.use("*", async (c, next) => {
  const expected = c.env.ADMIN_TOKEN;
  const given = (c.req.header("Authorization") ?? "").replace(/^Bearer /, "");
  if (!expected || !timingSafeEqual(expected, given)) return c.notFound();
  await next();
});

const CONTENT_TYPES: ContentType[] = ["comment", "article", "fit", "layout"];

const log = (db: D1Database, action: string, characterId: number | null, contentId: string | null, detail = "") =>
  db.prepare(`INSERT INTO admin_log (at, action, character_id, content_id, detail) VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(nowIso(), action, characterId, contentId, detail).run();

const text = (value: unknown, most: number): string => (typeof value === "string" ? value.trim().slice(0, most) : "");

const characterId = (raw: string): number | null => (/^[1-9]\d{0,14}$/.test(raw) ? Number(raw) : null);

// ── Characters ───────────────────────────────────────────────────────────────

interface CharacterRow {
  character_id: number; name: string; first_seen: string; last_sign_in: string; last_seen: string | null; last_used: string | null; app_version: string | null;
  banned_at: string | null; ban_reason: string | null; banned_until: string | null; note: string | null; note_at: string | null;
  signed_in: number; comments: number; documents: number; removed: number; open_reports: number;
}

/** The day a client last called, kept for every version of the app; the time is that day's first call. */
const LAST_USED = `(SELECT MAX(k.last_used) FROM api_keys k WHERE k.character_id = c.character_id)`;

const CHARACTER = `SELECT c.character_id, c.name, c.first_seen, c.last_sign_in, c.last_seen, c.app_version,
    c.banned_at, c.ban_reason, c.banned_until, c.note, c.note_at,
    EXISTS (SELECT 1 FROM api_keys k WHERE k.character_id = c.character_id) AS signed_in,
    ${LAST_USED} AS last_used,
    (SELECT COUNT(*) FROM content t WHERE t.character_id = c.character_id AND t.type = 'comment' AND t.removed_at IS NULL) AS comments,
    (SELECT COUNT(*) FROM content t WHERE t.character_id = c.character_id AND t.type <> 'comment' AND t.removed_at IS NULL) AS documents,
    (SELECT COUNT(*) FROM content t WHERE t.character_id = c.character_id AND t.removed_by IN ('admin', 'ban')) AS removed,
    (SELECT COUNT(DISTINCT r.content_id) FROM reports r JOIN content t ON t.id = r.content_id
      WHERE t.character_id = c.character_id AND r.state = 'open') AS open_reports
  FROM characters c`;

/** A ban counts until its end, when it has one. */
const BANNED = (now: string) => `(c.banned_at IS NOT NULL AND (c.banned_until IS NULL OR c.banned_until > ${now}))`;

const shownCharacter = (r: CharacterRow, online: string) => ({
  id: r.character_id,
  name: r.name,
  firstSeen: r.first_seen,
  lastSignIn: r.last_sign_in,
  lastSeen: r.last_seen,
  lastUsed: r.last_used,
  online: r.last_seen !== null && r.last_seen > online && r.signed_in === 1,
  signedIn: r.signed_in === 1,
  appVersion: r.app_version,
  ban: r.banned_at ? { at: r.banned_at, reason: r.ban_reason ?? "", until: r.banned_until, active: !r.banned_until || r.banned_until > nowIso() } : null,
  note: r.note ?? "",
  noteAt: r.note_at,
  comments: r.comments,
  documents: r.documents,
  removed: r.removed,
  openReports: r.open_reports,
});

admin.get("/characters", async (c) => {
  const values: (string | number | null)[] = [];
  const bind = (v: string | number | null) => `?${values.push(v)}`;
  const where: string[] = ["1 = 1"];

  const q = c.req.query("q")?.trim();
  if (q) where.push(/^\d+$/.test(q) ? `c.character_id = ${bind(Number(q))}` : holds("c.name", bind(q)));

  switch (c.req.query("show")) {
    case "online": where.push(`c.last_seen > ${bind(onlineSince(c.env))} AND EXISTS (SELECT 1 FROM api_keys k WHERE k.character_id = c.character_id)`); break;
    case "banned": where.push(BANNED(bind(nowIso()))); break;
    case "noted": where.push(`c.note <> ''`); break;
    case "reported": where.push(`EXISTS (SELECT 1 FROM reports r JOIN content t ON t.id = r.content_id WHERE t.character_id = c.character_id AND r.state = 'open')`); break;
  }

  // Last heard from: the app running, or failing that its last call, or the last sign-in.
  const sort = c.req.query("sort") === "name" ? "c.name COLLATE NOCASE" : c.req.query("sort") === "first" ? "c.first_seen" : `COALESCE(c.last_seen, ${LAST_USED}, c.last_sign_in)`;
  // Names from A, times from the latest, unless asked for the other way round.
  const order = c.req.query("order");
  const down = order === "asc" || order === "desc" ? order === "desc" : c.req.query("sort") !== "name";
  const [at, id] = decodeCursor(c.req.query("cursor"));
  if (at !== null) where.push(`(${sort}, c.character_id) ${down ? "<" : ">"} (${bind(at)}, ${bind(Number(id))})`);

  const limit = pageSize(c.req.query("limit"), 100, 200);
  const rows = await c.env.DB.prepare(
    `${CHARACTER} WHERE ${where.join(" AND ")} ORDER BY ${sort} ${down ? "DESC" : "ASC"}, c.character_id ${down ? "DESC" : "ASC"} LIMIT ${bind(limit + 1)}`,
  ).bind(...values).all<CharacterRow>();

  const page = rows.results.slice(0, limit), last = page[page.length - 1];
  const key = (r: CharacterRow) => c.req.query("sort") === "name" ? r.name : c.req.query("sort") === "first" ? r.first_seen : r.last_seen ?? r.last_used ?? r.last_sign_in;
  const online = onlineSince(c.env);
  return c.json({
    characters: page.map((r) => shownCharacter(r, online)),
    nextCursor: rows.results.length > limit && last ? encodeCursor(key(last), last.character_id) : null,
  });
});

async function oneCharacter(env: Bindings, id: number) {
  const row = await env.DB.prepare(`${CHARACTER} WHERE c.character_id = ?1`).bind(id).first<CharacterRow>();
  return row ? shownCharacter(row, onlineSince(env)) : null;
}

admin.get("/characters/:id", async (c) => {
  const id = characterId(c.req.param("id"));
  const found = id ? await oneCharacter(c.env, id) : null;
  if (!id || !found) return c.notFound();
  const [images, held, acts] = await Promise.all([
    listImages(c.env.DB, id, 50, null),
    usage(c.env.DB, id),
    c.env.DB.prepare(`SELECT at, action, content_id AS contentId, detail FROM admin_log WHERE character_id = ?1 ORDER BY id DESC LIMIT 100`).bind(id).all(),
  ]);
  return c.json({
    ...found,
    usage: held,
    images: images.images.map((i) => ({ ...i, url: imageUrl(c.env.IMAGE_HOST, i.id, i.type) })),
    log: acts.results,
  });
});

admin.put("/characters/:id/note", async (c) => {
  const id = characterId(c.req.param("id"));
  const sent = await readJson(c, 50_000);
  if (!id || typeof sent?.note !== "string") return fail(c, 400, "bad_request", "Send note.");
  const saved = await c.env.DB.prepare(`UPDATE characters SET note = ?2, note_at = ?3 WHERE character_id = ?1`)
    .bind(id, text(sent.note, 10_000), nowIso()).run();
  if (saved.meta.changes === 0) return c.notFound();
  await log(c.env.DB, "note", id, null);
  return c.json(await oneCharacter(c.env, id));
});

/**
 * Bans a character, or changes the ban they have: reason and end. Their keys stop working, what they
 * posted is taken down, and their images are deleted.
 *
 * ⚠️ Lifting a ban puts the posts back, and so does its end, within the day. The images are gone for
 * good, and so are the keys. Reports stay open: a post decided against stays down after the ban.
 */
admin.post("/characters/:id/ban", async (c) => {
  const id = characterId(c.req.param("id"));
  if (!id) return fail(c, 400, "bad_request", "That is not a character id.");
  // ⚠️ The end is always said, null meaning for good: a body cut short must not ban for ever.
  const sent = await readJson(c, 10_000);
  if (!sent || sent.until === undefined) return fail(c, 400, "bad_request", "Send reason, and until: a time, or null for good.");
  const reason = text(sent.reason, 1000);
  let until: string | null = null;
  if (sent.until !== null) {
    const at = typeof sent.until === "string" ? Date.parse(sent.until) : NaN;
    if (!(at > Date.now())) return fail(c, 400, "bad_request", "until must be a time still to come.");
    until = new Date(at).toISOString();
  }

  const now = nowIso();
  await c.env.DB.batch([
    // An ended ban starts again from now; one still running keeps the day it began.
    c.env.DB.prepare(`INSERT INTO characters (character_id, name, first_seen, last_sign_in, banned_at, ban_reason, banned_until) VALUES (?1, '', ?2, ?2, ?2, ?3, ?4)
                      ON CONFLICT (character_id) DO UPDATE SET ban_reason = ?3, banned_until = ?4,
                        banned_at = CASE WHEN banned_at IS NULL OR banned_until <= ?2 THEN ?2 ELSE banned_at END`).bind(id, now, reason, until),
    c.env.DB.prepare(`DELETE FROM api_keys WHERE character_id = ?1`).bind(id),
  ]);
  const contentRemoved = await removeAllOf(c.env.DB, id, "ban", reason);
  const imagesRemoved = await banImages(c.env.DB, c.env.IMAGES, id);
  await log(c.env.DB, "ban", id, null, `${until ? `until ${until}` : "for good"}: ${reason}`);
  return c.json({ banned: true, until, imagesRemoved, contentRemoved });
});

admin.post("/characters/:id/unban", async (c) => {
  const id = characterId(c.req.param("id"));
  if (!id) return fail(c, 400, "bad_request", "That is not a character id.");
  await c.env.DB.prepare(`UPDATE characters SET banned_at = NULL, ban_reason = NULL, banned_until = NULL WHERE character_id = ?1`).bind(id).run();
  const contentRestored = await restoreBanned(c.env.DB, id);
  await log(c.env.DB, "unban", id, null);
  return c.json({ banned: false, contentRestored });
});

// ── Content and reports ──────────────────────────────────────────────────────

const shownReport = (r: ReportRow) => ({
  reporter: { id: r.reporter_id, name: r.name }, reason: r.reason, note: r.note, version: r.content_version,
  createdAt: r.created_at, state: r.state, decidedAt: r.decided_at,
});

const shownContent = (r: ContentRow, reports: ReportRow[]) => ({
  id: r.id, type: r.type, title: r.title, body: r.body, tags: JSON.parse(r.tags) as string[], subjects: JSON.parse(r.subjects) as object[],
  author: { id: r.character_id, name: r.name }, version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  removed: r.removed_at ? { at: r.removed_at, by: r.removed_by, reason: r.removed_reason ?? "" } : null,
  reports: reports.filter((x) => x.content_id === r.id).map(shownReport),
});

/** What is waiting for a decision, the longest wait first. */
admin.get("/reports", async (c) => {
  const waiting = await openReports(c.env.DB, pageSize(c.req.query("limit"), 50, 100));
  const ids = waiting.map((w) => w.id);
  const [rows, reports] = await Promise.all([
    Promise.all(ids.map((id) => findContent(c.env.DB, id))),
    reportsAbout(c.env.DB, ids),
  ]);
  return c.json({ content: rows.filter((r) => r !== null).map((r) => shownContent(r, reports)) });
});

admin.get("/content", async (c) => {
  const type = c.req.query("type"), state = c.req.query("state"), author = c.req.query("author");
  if (type && !CONTENT_TYPES.includes(type as ContentType)) return fail(c, 400, "bad_request", "That is not a type of content.");
  const page = await listContent(c.env.DB, {
    types: type ? [type as ContentType] : CONTENT_TYPES,
    state: state === "live" || state === "removed" ? state : "all",
    authorId: author ? characterId(author) : null,
    text: c.req.query("q"),
  }, pageSize(c.req.query("limit"), 50, 100), c.req.query("cursor"));
  const reports = await reportsAbout(c.env.DB, page.rows.map((r) => r.id));
  return c.json({ content: page.rows.map((r) => shownContent(r, reports)), nextCursor: page.nextCursor });
});

admin.get("/content/:id", async (c) => {
  const row = await findContent(c.env.DB, c.req.param("id"));
  if (!row) return c.notFound();
  const [reports, versions] = await Promise.all([
    reportsAbout(c.env.DB, [row.id]),
    c.env.DB.prepare(`SELECT version, title, body, replaced_at AS replacedAt FROM content_versions WHERE content_id = ?1 ORDER BY version DESC`)
      .bind(row.id).all(),
  ]);
  return c.json({ ...shownContent(row, reports), versions: versions.results });
});

/** The reports are wrong, or not enough: the piece stays up and leaves the queue. */
admin.post("/content/:id/dismiss", async (c) => {
  const row = await findContent(c.env.DB, c.req.param("id"));
  if (!row) return c.notFound();
  const closed = await decideReports(c.env.DB, row.id, "dismissed");
  await log(c.env.DB, "dismiss", row.character_id, row.id, `${closed} reports`);
  return c.json({ dismissed: closed });
});

admin.post("/content/:id/take-down", async (c) => {
  const row = await findContent(c.env.DB, c.req.param("id"));
  if (!row) return c.notFound();
  const reason = text((await readJson(c, 10_000))?.reason, 1000);
  const removed = await removeContent(c.env.DB, row.id, "admin", reason);
  // Its author or a ban may have got there first. It still counts as decided against: it is then
  // kept, and stays down when the ban ends.
  if (!removed && row.removed_by !== "admin")
    await c.env.DB.prepare(`UPDATE content SET removed_by = 'admin', removed_reason = ?2 WHERE id = ?1`).bind(row.id, reason).run();
  const closed = await decideReports(c.env.DB, row.id, "upheld");
  await log(c.env.DB, "take-down", row.character_id, row.id, reason);
  return c.json({ removed: true, upheld: closed });
});

admin.post("/content/:id/restore", async (c) => {
  const row = await findContent(c.env.DB, c.req.param("id"));
  if (!row) return c.notFound();
  if (!await restoreContent(c.env.DB, row.id)) return fail(c, 409, "not_removed", "Only what an admin or a ban removed can be put back.");
  await log(c.env.DB, "restore", row.character_id, row.id);
  return c.json({ restored: true });
});

// ── Images ───────────────────────────────────────────────────────────────────

admin.get("/images/:id", async (c) => {
  const found = await ownerOf(c.env.DB, c.req.param("id"));
  return found ? c.json({ ...found, url: imageUrl(c.env.IMAGE_HOST, found.id, found.type) }) : c.notFound();
});

admin.post("/images/:id/take-down", async (c) => {
  const id = c.req.param("id");
  const found = await ownerOf(c.env.DB, id);
  if (!await takeDown(c.env.DB, c.env.IMAGES, id)) return c.notFound();
  await log(c.env.DB, "image-take-down", found?.characterId ?? null, id);
  return c.json({ removed: true });
});

// ── The whole service ────────────────────────────────────────────────────────

admin.get("/stats", async (c) => {
  const now = nowIso(), day = new Date(Date.now() - 86_400_000).toISOString(), month = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const row = await c.env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM characters WHERE name <> '') AS characters,
            (SELECT COUNT(*) FROM characters c WHERE c.last_seen > ?1 AND EXISTS (SELECT 1 FROM api_keys k WHERE k.character_id = c.character_id)) AS online,
            (SELECT COUNT(*) FROM characters WHERE last_seen > ?2) AS seenToday,
            (SELECT COUNT(*) FROM characters WHERE last_seen > ?3) AS seenThisMonth,
            (SELECT COUNT(*) FROM characters c WHERE ${BANNED("?4")}) AS banned,
            (SELECT COUNT(DISTINCT content_id) FROM reports WHERE state = 'open') AS openReports,
            (SELECT COUNT(*) FROM content WHERE type = 'comment' AND removed_at IS NULL) AS comments,
            (SELECT COUNT(*) FROM content WHERE type <> 'comment' AND removed_at IS NULL) AS documents,
            (SELECT COUNT(*) FROM images WHERE expires_at > ?4) AS images,
            (SELECT COALESCE(SUM(size), 0) FROM images WHERE expires_at > ?4) AS imageBytes`,
  ).bind(onlineSince(c.env), day, month, now).first();
  return c.json({ ...row, version: c.env.SERVICE_VERSION });
});

admin.get("/log", async (c) => {
  const limit = pageSize(c.req.query("limit"), 100, 500), before = characterId(c.req.query("before") ?? "") ?? Number.MAX_SAFE_INTEGER;
  const rows = await c.env.DB.prepare(
    `SELECT l.id, l.at, l.action, l.character_id AS characterId, c.name AS characterName, l.content_id AS contentId, l.detail
     FROM admin_log l LEFT JOIN characters c ON c.character_id = l.character_id WHERE l.id < ?2 ORDER BY l.id DESC LIMIT ?1`,
  ).bind(limit + 1, before).all<{ id: number }>();
  const page = rows.results.slice(0, limit);
  return c.json({ log: page, nextBefore: rows.results.length > limit ? page[page.length - 1].id : null });
});
