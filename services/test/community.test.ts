import { afterAll, describe, expect, it } from "vitest";
import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { editContent, endBans, findContent, purgeRemoved } from "../src/content";
import { ADMIN, API, bearer, call, CALLED, DESCRIBED, signedIn } from "./helpers";

const RIFTER = { kind: "type", id: 587 };
const SYSTEM = { kind: "system", id: 30000142 };

const send = (key: string, method: string, path: string, body?: unknown) =>
  call(`${API}/v1/${path}`, { method, headers: bearer(key), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const admin = (method: string, path: string, body?: unknown) =>
  call(`${API}/v1/admin/${path}`, { method, headers: ADMIN, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

const comment = async (key: string, body: string, subject: object = RIFTER) => {
  const r = await send(key, "POST", "comments", { subject, body });
  expect(r.status).toBe(201);
  return r.json<any>();
};
const read = async (key: string, subject = "type:587", more = "") => (await send(key, "GET", `comments?subject=${subject}${more}`)).json<any>();
const refusal = async (r: Response) => [r.status, (await r.json<any>()).error];
const article = (over: object = {}) => ({ type: "article", title: "Mining", body: "# Rocks\n\nShoot them.", tags: ["Mining"], subjects: [RIFTER, SYSTEM], ...over });

describe("comments", () => {
  it("one character's comment is there for another, newest first, and marked as whose it is", async () => {
    const a = await signedIn(11001), b = await signedIn(11002);
    const first = await comment(a, "Cheap and cheerful.", { kind: "type", id: 588 });
    await env.DB.prepare(`UPDATE content SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?1`).bind(first.id).run();
    const second = await comment(b, "  Dies fast.\r\nStill good. ", { kind: "type", id: 588 });
    expect(second.body).toBe("Dies fast.\nStill good.");

    const seen = await read(a, "type:588");
    expect(seen.comments.map((c: any) => [c.author.name, c.mine])).toEqual([["Pilot 11002", false], ["Pilot 11001", true]]);
    expect(seen.counts).toEqual({ id: 588, comments: 2, documents: 0 });

    const page = await read(a, "type:588", "&limit=1");
    expect(page.comments.map((c: any) => c.id)).toEqual([second.id]);
    const next = await read(a, "type:588", `&limit=1&cursor=${encodeURIComponent(page.nextCursor)}`);
    expect(next.comments.map((c: any) => c.id)).toEqual([first.id]);
    expect(next.nextCursor).toBeNull();
  });

  it("needs a sign-in to read as well as to write", async () => {
    expect((await call(`${API}/v1/comments?subject=type:587`)).status).toBe(401);
    expect((await call(`${API}/v1/comments`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await call(`${API}/v1/subjects/type`)).status).toBe(401);
    expect((await call(`${API}/v1/documents`)).status).toBe(401);
  });

  it("refuses a subject that is not one, a player's structure among them", async () => {
    const key = await signedIn(11003);
    for (const subject of [undefined, { kind: "structure", id: 5 }, { kind: "station", id: 1035466617946 }, { kind: "system", id: 587 }, { kind: "type", id: 1.5 }, { kind: "type", id: "x" }])
      expect(await refusal(await send(key, "POST", "comments", { subject, body: "x" }))).toEqual([400, "bad_subject"]);
    for (const subject of ["", "type", "type:", "type:abc", "type:1:2", "type:-4"])
      expect((await send(key, "GET", `comments?subject=${subject}`)).status).toBe(400);
  });

  it("refuses an empty, an overlong and a link-filled comment, and drops what cannot be seen", async () => {
    const key = await signedIn(11004);
    const post = (body: unknown) => send(key, "POST", "comments", { subject: SYSTEM, body });
    expect(await refusal(await post(" \n\u200e\u202e".replace("\u200e", "")))).toEqual([400, "empty"]);
    expect(await refusal(await post(undefined))).toEqual([400, "bad_request"]);
    expect(await refusal(await post("x".repeat(2001)))).toEqual([400, "too_long"]);
    expect(await refusal(await post("http://a https://b http://c HTTPS://d"))).toEqual([400, "too_many_links"]);
    expect((await comment(key, "a\u202eb\u0000c\u2066d\te", SYSTEM)).body).toBe("abcd\te");
  });

  it("only its author can change or remove it, and an edit keeps what was there", async () => {
    const a = await signedIn(11005), b = await signedIn(11006);
    const made = await comment(a, "First", { kind: "region", id: 10000002 });

    expect((await send(b, "PUT", `comments/${made.id}`, { body: "Mine now" })).status).toBe(404);
    expect((await send(b, "DELETE", `comments/${made.id}`)).status).toBe(404);
    expect((await send(a, "PUT", `comments/not-an-id`, { body: "x" })).status).toBe(404);

    const edited = await (await send(a, "PUT", `comments/${made.id}`, { body: "Second" })).json<any>();
    expect([edited.body, edited.version, edited.editedAt !== null]).toEqual(["Second", 2, true]);
    const kept = await (await admin("GET", `content/${made.id}`)).json<any>();
    expect(kept.versions.map((v: any) => [v.version, v.body])).toEqual([[1, "First"]]);

    // The same text again is no edit.
    expect((await (await send(a, "PUT", `comments/${made.id}`, { body: "Second" })).json<any>()).version).toBe(2);

    expect(await (await send(a, "DELETE", `comments/${made.id}`)).json()).toEqual({ removed: 1 });
    expect((await read(b, "region:10000002")).comments).toEqual([]);
    expect((await read(b, "region:10000002")).counts.comments).toBe(0);
    expect((await send(a, "PUT", `comments/${made.id}`, { body: "Third" })).status).toBe(404);
  });

  it("of two edits made from the same version, one wins and the other is told", async () => {
    const made = await comment(await signedIn(11008), "First", { kind: "type", id: 607 });
    const was = (await findContent(env.DB, made.id))!;
    const next = (body: string) => ({ title: "", body, tags: [], subjects: [{ kind: "type" as const, id: 607 }] });
    expect([await editContent(env.DB, was, next("A")), await editContent(env.DB, was, next("B"))]).toEqual([true, false]);
    expect((await findContent(env.DB, made.id))!.body).toBe("A");
  });

  it("stops at the day's limit, and a refused comment does not use it up", async () => {
    const key = await signedIn(11007);
    await send(key, "POST", "comments", { subject: SYSTEM, body: "" });
    for (let i = 0; i < 6; i++) await comment(key, `Number ${i}`, { kind: "constellation", id: 20000020 });
    const over = await send(key, "POST", "comments", { subject: SYSTEM, body: "One more" });
    expect(Number(over.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await refusal(over)).toEqual([429, "daily_limit"]);
  });
});

describe("documents", () => {
  it("is shared, listed without its text, read, changed from the version it was read at, and removed", async () => {
    const a = await signedIn(12001), b = await signedIn(12002);
    const made = await (await send(a, "POST", "documents", article())).json<any>();
    expect([made.version, made.tags, made.subjects, made.mine]).toEqual([1, ["mining"], [RIFTER, SYSTEM], true]);

    const listed = (await (await send(b, "GET", "documents?type=article&subject=system:30000142&tag=MINING&q=mini")).json<any>()).documents;
    expect(listed.map((d: any) => [d.id, d.body, d.excerpt.slice(0, 7)])).toEqual([[made.id, undefined, "# Rocks"]]);
    expect((await (await send(b, "GET", `documents/${made.id}`)).json<any>()).body).toBe("# Rocks\n\nShoot them.");

    expect((await send(b, "PUT", `documents/${made.id}`, { ...article(), version: 1 })).status).toBe(404);
    const changed = await (await send(a, "PUT", `documents/${made.id}`, { title: "Ice", body: "Cold.", subjects: [SYSTEM], version: 1 })).json<any>();
    expect([changed.title, changed.version, changed.subjects, changed.tags]).toEqual(["Ice", 2, [SYSTEM], []]);
    expect(await refusal(await send(a, "PUT", `documents/${made.id}`, { ...article(), version: 1 }))).toEqual([409, "changed"]);
    expect((await (await send(b, "GET", "documents?subject=type:587&author=12001")).json<any>()).documents).toEqual([]);

    expect((await send(b, "DELETE", `documents/${made.id}`)).status).toBe(404);
    expect((await send(a, "DELETE", `documents/${made.id}`)).status).toBe(200);
    expect((await send(b, "GET", `documents/${made.id}`)).status).toBe(404);
  });

  it("holds each type to its shape", async () => {
    const key = await signedIn(12003);
    const why = async (doc: object) => (await refusal(await send(key, "POST", "documents", doc)))[1];
    expect(await why(article({ type: "novel" }))).toBe("bad_request");
    expect(await why(article({ title: "  " }))).toBe("no_title");
    expect(await why(article({ title: "x".repeat(121) }))).toBe("too_long");
    expect(await why(article({ body: "x".repeat(50_001) }))).toBe("too_long");
    expect(await why(article({ tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }))).toBe("bad_tags");
    expect(await why(article({ subjects: [{ kind: "station", id: 1 }] }))).toBe("bad_subject");
    expect(await why({ type: "fit", title: "x", body: "Rifter" })).toBe("not_a_fit");
    expect(await why({ type: "layout", title: "x", body: "[1]" })).toBe("not_a_layout");
    expect(await why({ type: "layout", title: "x", body: "{" })).toBe("not_a_layout");

    expect((await send(key, "POST", "documents", { type: "fit", title: "Tackle", body: "[Rifter, Tackle]\n\nDamage Control II", subjects: [RIFTER] })).status).toBe(201);
    expect((await send(key, "POST", "documents", { type: "layout", title: "Three", body: "{\"version\":1}" })).status).toBe(201);
  });

  it("an article's pictures come from the image service and nowhere else", async () => {
    const key = await signedIn(12004);
    const post = (body: string) => send(key, "POST", "documents", article({ body }));
    expect((await post("![ok](https://img.test/0123.png)")).status).toBe(201);
    for (const body of ["![x](https://evil.example/a.png)", "![x]( <https://evil.example/a.png>)", "![x](http://img.test/a.png)", "![x](https://img.test.evil.example/a)", "![x][ref]\n\n[ref]: https://evil.example/a.png"])
      expect(await refusal(await post(body))).toEqual([400, "outside_picture"]);
  });

  it("a search is for the words, not a pattern", async () => {
    const key = await signedIn(12005);
    await send(key, "POST", "documents", article({ title: "100% tank" }));
    const found = async (q: string) => (await (await send(key, "GET", `documents?author=me&q=${encodeURIComponent(q)}`)).json<any>()).documents.length;
    expect([await found("0% t"), await found("%"), await found("_"), await found("' OR 1=1 --")]).toEqual([1, 1, 0, 0]);
  });
});

describe("counts, and deleting it all", () => {
  it("one call says which subjects have anything, and what an author deletes leaves it", async () => {
    const a = await signedIn(13001), b = await signedIn(13002);
    await comment(a, "One", { kind: "station", id: 60003760 });
    await comment(b, "Two", { kind: "station", id: 60003760 });
    await send(a, "POST", "documents", article({ subjects: [{ kind: "station", id: 60003760 }] }));
    const counts = async () => (await (await send(b, "GET", "subjects/station")).json<any>()).subjects;
    expect(await counts()).toEqual([{ id: 60003760, comments: 2, documents: 1 }]);

    expect(await (await send(a, "DELETE", "content/mine")).json()).toEqual({ removed: 2 });
    expect(await counts()).toEqual([{ id: 60003760, comments: 1, documents: 0 }]);
    expect((await send(b, "GET", "subjects/structure")).status).toBe(400);
  });

  it("what an author removed goes for good after 30 days, unless a report on it is open", async () => {
    const a = await signedIn(13003), b = await signedIn(13004);
    const gone = await comment(a, "Gone", { kind: "type", id: 600 }), held = await comment(a, "Held", { kind: "type", id: 600 }), fresh = await comment(a, "Fresh", { kind: "type", id: 600 });
    await send(b, "POST", `content/${held.id}/report`, { reason: "abuse" });
    await send(a, "DELETE", "content/mine");
    await env.DB.prepare(`UPDATE content SET removed_at = '2020-01-01T00:00:00.000Z' WHERE id IN (?1, ?2)`).bind(gone.id, held.id).run();
    expect(await purgeRemoved(env.DB)).toBe(1);
    const there = async (id: string) => (await admin("GET", `content/${id}`)).status;
    expect([await there(gone.id), await there(held.id), await there(fresh.id)]).toEqual([404, 200, 200]);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM content_subjects WHERE content_id = ?1`).bind(gone.id).first<any>()).n).toBe(0);
  });
});

describe("reports and decisions", () => {
  it("a reported comment waits in the queue, is taken down, and can be put back", async () => {
    const a = await signedIn(14001), b = await signedIn(14002), d = await signedIn(14003);
    const bad = await comment(a, "Something nasty", { kind: "type", id: 601 });
    expect(await refusal(await send(a, "POST", `content/${bad.id}/report`, { reason: "abuse" }))).toEqual([400, "own_content"]);
    expect((await send(b, "POST", `content/${bad.id}/report`, { reason: "dislike" })).status).toBe(400);
    expect((await send(b, "POST", `content/${"0".repeat(32)}/report`, { reason: "spam" })).status).toBe(404);
    await send(b, "POST", `content/${bad.id}/report`, { reason: "abuse", note: "Read it." });
    await send(b, "POST", `content/${bad.id}/report`, { reason: "spam" });
    await send(d, "POST", `content/${bad.id}/report`, { reason: "scam" });

    // Reported is not removed.
    expect((await read(b, "type:601")).comments.length).toBe(1);

    const queue = async () => (await (await admin("GET", "reports")).json<any>()).content.filter((c: any) => c.author.id === 14001);
    const [waiting] = await queue();
    expect([waiting.body, waiting.reports.map((r: any) => [r.reporter.name, r.reason, r.note])])
      .toEqual(["Something nasty", [["Pilot 14002", "abuse", "Read it."], ["Pilot 14003", "scam", ""]]]);

    expect(await (await admin("POST", `content/${bad.id}/take-down`, { reason: "Abuse" })).json()).toEqual({ removed: true, upheld: 2 });
    expect(await queue()).toEqual([]);
    expect((await read(b, "type:601")).comments).toEqual([]);
    expect((await read(b, "type:601")).counts.comments).toBe(0);

    expect((await admin("POST", `content/${bad.id}/restore`)).status).toBe(200);
    expect((await read(b, "type:601")).counts.comments).toBe(1);
    expect((await admin("POST", `content/${bad.id}/restore`)).status).toBe(409);
  });

  it("dismissed stays up, and only a new version can be reported again by the same reader", async () => {
    const a = await signedIn(14004), b = await signedIn(14005);
    const made = await comment(a, "Fine", { kind: "type", id: 602 });
    const report = () => send(b, "POST", `content/${made.id}/report`, { reason: "wrong" });
    const open = async () => (await (await admin("GET", `content/${made.id}`)).json<any>()).reports.filter((r: any) => r.state === "open").length;
    await report();
    expect(await (await admin("POST", `content/${made.id}/dismiss`)).json()).toEqual({ dismissed: 1 });
    await report();
    expect(await open()).toBe(0);
    await send(a, "PUT", `comments/${made.id}`, { body: "Not fine" });
    await report();
    expect(await open()).toBe(1);
    expect((await read(b, "type:602")).comments.length).toBe(1);
  });

  it("what its author deleted cannot be put back, unless it was then decided against", async () => {
    const a = await signedIn(14006), b = await signedIn(14007);
    const made = await comment(a, "Hit and run", { kind: "type", id: 603 });
    await send(b, "POST", `content/${made.id}/report`, { reason: "abuse" });
    await send(a, "DELETE", `comments/${made.id}`);
    expect((await admin("POST", `content/${made.id}/restore`)).status).toBe(409);
    expect((await admin("POST", `content/${made.id}/take-down`, { reason: "Abuse" })).status).toBe(200);
    expect((await (await admin("GET", `content/${made.id}`)).json<any>()).removed.by).toBe("admin");
  });

  it("reports have a daily limit", async () => {
    const a = await signedIn(14008), b = await signedIn(14009);
    const made = await comment(a, "x", { kind: "type", id: 604 });
    for (let i = 0; i < 4; i++) expect((await send(b, "POST", `content/${made.id}/report`, { reason: "spam" })).status).toBe(200);
    expect((await send(b, "POST", `content/${made.id}/report`, { reason: "spam" })).status).toBe(429);
  });
});

describe("the admin's characters", () => {
  const one = async (id: number) => (await admin("GET", `characters/${id}`)).json<any>();
  const names = async (query: string) => (await (await admin("GET", `characters?${query}`)).json<any>()).characters.map((c: any) => c.id);

  it("says who is online from the app's own calls, and writes no more than once an interval", async () => {
    const key = await signedIn(15001);
    expect([(await one(15001)).online, (await one(15001)).lastSeen]).toEqual([false, null]);
    expect(await (await send(key, "POST", "presence", { version: "0.9.21" })).json()).toEqual({ nextInSeconds: 600 });
    const now = await one(15001);
    expect([now.online, now.appVersion]).toEqual([true, "0.9.21"]);
    expect(await names("show=online&q=Pilot 15001")).toEqual([15001]);

    await send(key, "POST", "presence", { version: "0.9.21" });
    expect((await one(15001)).lastSeen).toBe(now.lastSeen);

    await env.DB.prepare(`UPDATE characters SET last_seen = ?1 WHERE character_id = 15001`).bind(new Date(Date.now() - 26 * 60_000).toISOString()).run();
    expect((await one(15001)).online).toBe(false);
    await send(key, "POST", "presence", {});
    expect((await one(15001)).online).toBe(true);
    await send(key, "POST", "auth/sign-out");
    expect((await one(15001)).online).toBe(false);
  });

  it("says when a client that never tells last called, and orders by it", async () => {
    await signedIn(15061); await signedIn(15062);
    const left = await signedIn(15063);
    const used = (id: number, at: string) => env.DB.prepare(`UPDATE api_keys SET last_used = ?2 WHERE character_id = ?1`).bind(id, at).run();
    await used(15061, "2026-11-20T10:00:00.000Z");
    await used(15062, "2026-12-01T10:00:00.000Z");
    await send(left, "POST", "auth/sign-out");
    await env.DB.prepare(`UPDATE characters SET last_sign_in = '2026-11-25T10:00:00.000Z' WHERE character_id BETWEEN 15061 AND 15063`).run();
    const found = await one(15061);
    expect([found.lastSeen, found.lastUsed, found.online]).toEqual([null, "2026-11-20T10:00:00.000Z", false]);
    expect((await one(15063)).lastUsed).toBeNull();
    expect(await names("q=Pilot 1506")).toEqual([15062, 15063, 15061]);

    // A page at a time gives the same.
    const seen: number[] = [];
    for (let cursor: string | null = ""; cursor !== null;) {
      const page: any = await (await admin("GET", `characters?q=Pilot 1506&limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).json();
      seen.push(...page.characters.map((p: any) => p.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([15062, 15063, 15061]);
  });

  it("lists every page once, in each order", async () => {
    for (const id of [15010, 15011, 15012, 15013, 15014]) await signedIn(id);
    for (const sort of ["seen", "name", "first"]) {
      const got: number[] = [];
      let cursor = "";
      do {
        const page = await (await admin("GET", `characters?q=Pilot 1501&limit=2&sort=${sort}${cursor}`)).json<any>();
        got.push(...page.characters.map((c: any) => c.id));
        cursor = page.nextCursor ? `&cursor=${encodeURIComponent(page.nextCursor)}` : "";
      } while (cursor);
      expect([...got].sort()).toEqual([15010, 15011, 15012, 15013, 15014]);
    }
    expect(await names("q=15012")).toEqual([15012]);
  });

  it("keeps a note, which the character is never sent", async () => {
    const key = await signedIn(15002);
    expect((await (await admin("PUT", "characters/15002/note", { note: "Helped with testing" })).json<any>()).note).toBe("Helped with testing");
    expect(await names("show=noted&q=15002")).toEqual([15002]);
    expect(await (await send(key, "GET", "me")).text()).not.toContain("testing");
    await signedIn(15002);
    expect((await one(15002)).note).toBe("Helped with testing");
    expect((await one(15002)).log.map((l: any) => l.action)).toEqual(["note"]);
    expect((await admin("PUT", "characters/99999/note", { note: "x" })).status).toBe(404);
  });

  it("a ban takes the posts down, can be changed, ends by itself, and gives the posts back when lifted", async () => {
    const key = await signedIn(15003), reader = await signedIn(15004);
    const own = await comment(key, "Deleted by me", { kind: "type", id: 605 });
    await send(key, "DELETE", `comments/${own.id}`);
    await comment(key, "Still up", { kind: "type", id: 605 });

    const until = new Date(Date.now() + 86_400_000).toISOString();
    expect(await (await admin("POST", "characters/15003/ban", { reason: "Spam", until })).json())
      .toEqual({ banned: true, until, imagesRemoved: 0, contentRemoved: 1 });
    expect((await read(reader, "type:605")).comments).toEqual([]);
    expect((await send(key, "GET", "me")).status).toBe(401);
    const began = (await one(15003)).ban.at;

    await admin("POST", "characters/15003/ban", { reason: "Spam, twice", until: null });
    expect((await one(15003)).ban).toEqual({ at: began, reason: "Spam, twice", until: null, active: true });
    expect(await names("show=banned&q=15003")).toEqual([15003]);
    expect((await admin("POST", "characters/15003/ban", { until: "2020-01-01" })).status).toBe(400);
    expect((await admin("POST", "characters/15003/ban", { until: "soon" })).status).toBe(400);
    // One that does not say when it ends, or cannot be read, bans nobody.
    expect((await admin("POST", "characters/15004/ban", { reason: "No end" })).status).toBe(400);
    expect((await call(`${API}/v1/admin/characters/15004/ban`, { method: "POST", headers: ADMIN, body: "{" })).status).toBe(400);
    expect((await one(15004)).ban).toBeNull();

    // Past its end, it no longer holds.
    await env.DB.prepare(`UPDATE characters SET banned_until = '2020-01-01T00:00:00.000Z' WHERE character_id = 15003`).run();
    expect(await names("show=banned&q=15003")).toEqual([]);
    await signedIn(15003);

    expect(await (await admin("POST", "characters/15003/unban")).json()).toEqual({ banned: false, contentRestored: 1 });
    expect((await read(reader, "type:605")).comments.map((c: any) => c.body)).toEqual(["Still up"]);
    expect((await one(15003)).log.map((l: any) => l.action)).toEqual(["unban", "ban", "ban"]);
  });

  it("a ban that has run its time ends by itself, but a post decided against stays down", async () => {
    const key = await signedIn(15020), reader = await signedIn(15021);
    const about = { kind: "type", id: 697 };
    const fine = await comment(key, "Fine", about), bad = await comment(key, "Not fine", about);
    await send(reader, "POST", `content/${bad.id}/report`, { reason: "abuse", note: "" });
    await admin("POST", "characters/15020/ban", { reason: "A week", until: new Date(Date.now() + 86_400_000).toISOString() });
    await admin("POST", "characters/15021/ban", { reason: "For good", until: null });

    expect((await one(15020)).openReports).toBe(1);   // Still to be decided, though it is down.
    await admin("POST", `content/${bad.id}/take-down`, { reason: "Abuse" });
    expect(await endBans(env.DB)).toBe(0);

    await env.DB.prepare(`UPDATE characters SET banned_until = '2020-01-01T00:00:00.000Z' WHERE character_id = 15020`).run();
    const daily = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, daily);
    await waitOnExecutionContext(daily);
    expect((await one(15020)).ban).toBeNull();
    expect((await one(15020)).log[0]).toMatchObject({ action: "ban-ended", detail: "1 posts put back" });
    expect((await one(15021)).ban.active).toBe(true);
    expect((await read(await signedIn(15022), "type:697")).comments.map((c: any) => c.id)).toEqual([fine.id]);
    expect((await findContent(env.DB, bad.id))?.removed_by).toBe("admin");
  });

  it("searches for more than a few words, in any language", async () => {
    const key = await signedIn(15023);
    const long = "Руководство по добыче руды в опасных системах для новичков";
    expect((await send(key, "POST", "documents", article({ title: long }))).status).toBe(201);
    const found = await (await send(key, "GET", `documents?q=${encodeURIComponent(long)}`)).json<any>();
    expect(found.documents.map((d: any) => d.title)).toEqual([long]);
    expect((await (await send(key, "GET", "documents?q=100%25_")).json<any>()).documents).toEqual([]);
    expect((await (await admin("GET", `content?q=${encodeURIComponent(long)}`)).json<any>()).content).toHaveLength(1);
    expect(await names(`q=${"x".repeat(80)}`)).toEqual([]);
  });

  it("lists characters either way round, one without a name among them, and pages through the log", async () => {
    for (const id of [15031, 15032]) await signedIn(id);
    await admin("POST", "characters/15030/ban", { reason: "Before ever signing in", until: null });
    const all = async (more: string) => {
      const got: number[] = [];
      let cursor = "";
      do {
        const page = await (await admin("GET", `characters?limit=1${more}${cursor}`)).json<any>();
        got.push(...page.characters.map((x: any) => x.id));
        cursor = page.nextCursor ? `&cursor=${encodeURIComponent(page.nextCursor)}` : "";
      } while (cursor && got.length < 500);
      return got;
    };
    const up = await all("&sort=name&order=asc"), down = await all("&sort=name&order=desc");
    expect(new Set(up).size).toBe(up.length);
    expect(up[0]).toBe(15030);
    expect(down).toEqual([...up].reverse());

    const first = await (await admin("GET", "log?limit=2")).json<any>();
    const next = await (await admin("GET", `log?limit=2&before=${first.nextBefore}`)).json<any>();
    expect(next.log[0].id).toBeLessThan(first.log[1].id);
    expect((await (await admin("GET", "log?limit=500")).json<any>()).nextBefore).toBeNull();
  });

  it("finds content by its text and state, and sums the service up", async () => {
    const key = await signedIn(15005);
    const made = await comment(key, "A needle here", { kind: "type", id: 606 });
    await admin("POST", `content/${made.id}/take-down`, {});
    const ids = async (q: string) => (await (await admin("GET", `content?${q}`)).json<any>()).content.map((c: any) => c.id);
    expect([await ids("q=needle&state=removed"), await ids("q=needle&state=live"), await ids("author=15005&type=comment")]).toEqual([[made.id], [], [made.id]]);
    const stats = await (await admin("GET", "stats")).json<any>();
    expect(stats.characters).toBeGreaterThan(5);
    expect((await (await admin("GET", "log?limit=1")).json<any>()).log[0]).toMatchObject({ action: "take-down", characterName: "Pilot 15005", contentId: made.id });
  });

  it("answers as if it were not there to anyone without the token", async () => {
    const key = await signedIn(15006);
    for (const path of ["characters", "characters/15006", "reports", "content", "stats", "log"]) {
      expect((await send(key, "GET", `admin/${path}`)).status).toBe(404);
      expect((await call(`${API}/v1/admin/${path}`)).status).toBe(404);
    }
  });
});

afterAll(() => {
  // The image and sign-in calls are made by the other file.
  const here = DESCRIBED.filter((d) => !/\/v1\/(images|auth|me)/.test(d));
  expect(here.filter((d) => !CALLED.has(d)), "calls in openapi.yaml no test makes").toEqual([]);
});
