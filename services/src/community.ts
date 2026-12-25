// The calls behind comments, shared documents and reports. All of them need a signed-in character:
// what is public here is public to everyone signed in, not to the web.

import { Hono, type Context } from "hono";
import { requireKey } from "./auth";
import {
  addContent, commentsOn, countsFor, editContent, listContent, liveContent, removeAllOf, removeContent,
  shownComment, shownDocument, shownListed, subjectCounts, type ContentRow, type ContentType,
} from "./content";
import { countToday } from "./db";
import { limits, type AppEnv } from "./env";
import { fail, pageSize, readJson, secondsToNextUtcDay } from "./http";
import { addReport, REPORT_REASONS, type ReportReason } from "./reports";
import {
  clean, commentBody, DOCUMENT_TYPES, documentBody, documentTitle, parseSubject, refused, SUBJECT_KINDS,
  subjectOf, subjectsOf, tagsOf, type DocumentType, type Subject,
} from "./text";

const ID = /^[0-9a-f]{32}$/;
const MAX_BODY = 1_000_000;
const MAX_SUBJECTS = 20;

export const community = new Hono<AppEnv>();
community.use("*", requireKey);

const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", "That is not there, or has been removed.");

function overLimit(c: Context<AppEnv>, message: string) {
  c.header("Retry-After", String(secondsToNextUtcDay()));
  return fail(c, 429, "daily_limit", message);
}

/** The caller's own live piece of one of these types. Anybody else's reads as not there. */
async function own(c: Context<AppEnv>, ...types: ContentType[]): Promise<ContentRow | null> {
  const id = c.req.param("id") ?? "";
  if (!ID.test(id)) return null;
  const row = await liveContent(c.env.DB, id);
  return row && types.includes(row.type) && row.character_id === c.get("caller").characterId ? row : null;
}

// ── What has anything ────────────────────────────────────────────────────────

community.get("/subjects/:kind", async (c) => {
  const kind = c.req.param("kind");
  if (!(SUBJECT_KINDS as readonly string[]).includes(kind)) return fail(c, 400, "bad_subject", "That is not a kind of subject.");
  return c.json({ kind, subjects: await subjectCounts(c.env.DB, kind) });
});

// ── Comments ─────────────────────────────────────────────────────────────────

community.get("/comments", async (c) => {
  const subject = parseSubject(c.req.query("subject"));
  if (!subject) return fail(c, 400, "bad_subject", "Send subject as kind:id, such as type:587.");
  const page = await commentsOn(c.env.DB, subject, pageSize(c.req.query("limit"), 50, 100), c.req.query("cursor"));
  const reader = c.get("caller").characterId;
  return c.json({
    subject,
    counts: await countsFor(c.env.DB, subject),
    comments: page.rows.map((r) => shownComment(r, reader)),
    nextCursor: page.nextCursor,
  });
});

community.post("/comments", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const sent = await readJson(c, MAX_BODY);
  const asked = sent?.subject as Subject | undefined;
  const subject = subjectOf(asked?.kind, asked?.id);
  if (!sent || !subject) return fail(c, 400, "bad_subject", "Send subject with its kind and id.");
  const body = commentBody(sent.body, cap);
  if (refused(body)) return fail(c, 400, body.error, body.message);

  if (!await countToday(c.env.DB, caller.characterId, "comment", cap.maxCommentsPerDay))
    return overLimit(c, `At most ${cap.maxCommentsPerDay} comments a day.`);

  const id = await addContent(c.env.DB, caller.characterId, { type: "comment", title: "", body, tags: [], subjects: [subject] });
  return c.json(shownComment((await liveContent(c.env.DB, id))!, caller.characterId), 201);
});

community.put("/comments/:id", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const row = await own(c, "comment");
  if (!row) return notFound(c);
  const sent = await readJson(c, MAX_BODY);
  const body = commentBody(sent?.body, cap);
  if (refused(body)) return fail(c, 400, body.error, body.message);
  if (body === row.body) return c.json(shownComment(row, caller.characterId));

  if (!await countToday(c.env.DB, caller.characterId, "edit", cap.maxEditsPerDay))
    return overLimit(c, `At most ${cap.maxEditsPerDay} edits a day.`);
  if (!await editContent(c.env.DB, row, { title: "", body, tags: [], subjects: JSON.parse(row.subjects) as Subject[] }))
    return fail(c, 409, "changed", "This was changed somewhere else. Load it again.");
  return c.json(shownComment((await liveContent(c.env.DB, row.id))!, caller.characterId));
});

community.delete("/comments/:id", async (c) => {
  const row = await own(c, "comment");
  if (!row) return notFound(c);
  await removeContent(c.env.DB, row.id, "author");
  return c.json({ removed: 1 });
});

// ── Articles, fits and layouts ───────────────────────────────────────────────

community.get("/documents", async (c) => {
  const caller = c.get("caller");
  const type = c.req.query("type");
  if (type !== undefined && !(DOCUMENT_TYPES as readonly string[]).includes(type)) return fail(c, 400, "bad_request", "That is not a type of document.");
  const asked = c.req.query("subject");
  const subject = asked === undefined ? null : parseSubject(asked);
  if (asked !== undefined && !subject) return fail(c, 400, "bad_subject", "Send subject as kind:id, such as type:587.");
  const author = c.req.query("author");
  const authorId = author === undefined ? null : author === "me" ? caller.characterId : Number(author);
  if (authorId !== null && (!Number.isInteger(authorId) || authorId <= 0)) return fail(c, 400, "bad_request", "That is not a character id.");

  const page = await listContent(c.env.DB, {
    types: type ? [type as DocumentType] : [...DOCUMENT_TYPES],
    subject, authorId, tag: c.req.query("tag"), text: c.req.query("q")?.slice(0, 100),
  }, pageSize(c.req.query("limit"), 50, 100), c.req.query("cursor"));
  return c.json({ documents: page.rows.map((r) => shownListed(r, caller.characterId)), nextCursor: page.nextCursor });
});

community.get("/documents/:id", async (c) => {
  const id = c.req.param("id");
  const row = ID.test(id) ? await liveContent(c.env.DB, id) : null;
  return row && row.type !== "comment" ? c.json(shownDocument(row, c.get("caller").characterId)) : notFound(c);
});

/** What a document's title, text, tags and subjects come to, or why not. */
function documentParts(c: Context<AppEnv>, type: DocumentType, sent: Record<string, unknown>) {
  const title = documentTitle(sent.title);
  if (refused(title)) return title;
  const body = documentBody(type, sent.body, limits(c.env), c.env.IMAGE_HOST);
  if (refused(body)) return body;
  const tags = tagsOf(sent.tags);
  if (!tags) return { error: "bad_tags", message: "At most 8 tags, of up to 30 characters." };
  const subjects = subjectsOf(sent.subjects, MAX_SUBJECTS);
  if (!subjects) return { error: "bad_subject", message: `At most ${MAX_SUBJECTS} subjects, each with its kind and id.` };
  return { title, body, tags, subjects };
}

community.post("/documents", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const sent = await readJson(c, MAX_BODY);
  if (!sent || typeof sent.type !== "string" || !(DOCUMENT_TYPES as readonly string[]).includes(sent.type))
    return fail(c, 400, "bad_request", "Send type as article, fit or layout.");
  const type = sent.type as DocumentType;
  const parts = documentParts(c, type, sent);
  if (refused(parts)) return fail(c, 400, parts.error, parts.message);

  if (!await countToday(c.env.DB, caller.characterId, "document", cap.maxDocumentsPerDay))
    return overLimit(c, `At most ${cap.maxDocumentsPerDay} shared documents a day.`);
  const id = await addContent(c.env.DB, caller.characterId, { type, ...parts });
  return c.json(shownDocument((await liveContent(c.env.DB, id))!, caller.characterId), 201);
});

community.put("/documents/:id", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const row = await own(c, ...DOCUMENT_TYPES);
  if (!row) return notFound(c);
  const sent = await readJson(c, MAX_BODY);
  if (!sent) return fail(c, 400, "bad_request", "Send the document.");
  const parts = documentParts(c, row.type as DocumentType, sent);
  if (refused(parts)) return fail(c, 400, parts.error, parts.message);
  if (sent.version !== row.version) return fail(c, 409, "changed", "This was changed somewhere else. Load it again.");

  if (!await countToday(c.env.DB, caller.characterId, "edit", cap.maxEditsPerDay))
    return overLimit(c, `At most ${cap.maxEditsPerDay} edits a day.`);
  if (!await editContent(c.env.DB, row, parts)) return fail(c, 409, "changed", "This was changed somewhere else. Load it again.");
  return c.json(shownDocument((await liveContent(c.env.DB, row.id))!, caller.characterId));
});

community.delete("/documents/:id", async (c) => {
  const row = await own(c, ...DOCUMENT_TYPES);
  if (!row) return notFound(c);
  await removeContent(c.env.DB, row.id, "author");
  return c.json({ removed: 1 });
});

// ── Everything of mine, and reports ──────────────────────────────────────────

community.delete("/content/mine", async (c) =>
  c.json({ removed: await removeAllOf(c.env.DB, c.get("caller").characterId, "author") }));

community.post("/content/:id/report", async (c) => {
  const cap = limits(c.env), caller = c.get("caller");
  const id = c.req.param("id");
  const row = ID.test(id) ? await liveContent(c.env.DB, id) : null;
  if (!row) return notFound(c);
  if (row.character_id === caller.characterId) return fail(c, 400, "own_content", "This is yours: you can delete it.");
  const sent = await readJson(c, 10_000);
  if (typeof sent?.reason !== "string" || !(REPORT_REASONS as readonly string[]).includes(sent.reason))
    return fail(c, 400, "bad_request", `Send reason as one of ${REPORT_REASONS.join(", ")}.`);
  const note = typeof sent.note === "string" ? clean(sent.note).slice(0, 1000) : "";

  if (!await countToday(c.env.DB, caller.characterId, "report", cap.maxReportsPerDay))
    return overLimit(c, `At most ${cap.maxReportsPerDay} reports a day.`);
  await addReport(c.env.DB, id, row.version, caller.characterId, sent.reason as ReportReason, note);
  return c.json({ reported: true });
});
