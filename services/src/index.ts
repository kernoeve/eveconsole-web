// The calls the EVE Console app makes on eveconsole.com. README.md describes them.
//
// Two addresses, one Worker. api.* takes the app's calls and img.* only ever serves stored images,
// so nothing uploaded shares an address with anything that matters.

import { Hono, type Context } from "hono";
import { admin } from "./admin";
import { checkToken, requireKey, signIn } from "./auth";
import { community } from "./community";
import { endBans, purgeRemoved } from "./content";
import { usage } from "./db";
import { limits, type AppEnv, type Bindings } from "./env";
import { fail, readCapped, readJson, secondsToNextUtcDay } from "./http";
import { inspectImage } from "./image-format";
import { deleteImages, fetchImage, imageUrl, listImages, purgeExpired, storeImage, type StoredImage } from "./images";
import { presenceSeconds, seen } from "./presence";

const app = new Hono<AppEnv>();

const IMAGE_ID = /^[0-9a-f]{32}$/;
const MAX_DELETE_IDS = 90;
const MAX_LIST_PAGE = 200;

const shown = (c: Context<AppEnv>, image: StoredImage) => ({ ...image, url: imageUrl(c.env.IMAGE_HOST, image.id, image.type) });

// ── The image address serves images and nothing else ─────────────────────────

app.use("*", async (c, next) => {
  if (new URL(c.req.url).hostname !== c.env.IMAGE_HOST) return next();

  const match = /^\/([0-9a-f]{32})\.(png|jpg)$/.exec(new URL(c.req.url).pathname);
  if (!match || (c.req.method !== "GET" && c.req.method !== "HEAD")) return c.notFound();

  const object = await fetchImage(c.env.IMAGES, match[1]);
  const type = object?.httpMetadata?.contentType;
  if (!object || (type === "image/png" ? "png" : "jpg") !== match[2]) return c.notFound();

  // ⚠️ The type is the one found in the bytes at upload, and nothing here lets a browser treat an
  // upload as anything but a picture.
  return new Response(c.req.method === "HEAD" ? null : object.body, {
    headers: {
      "Content-Type": type ?? "application/octet-stream",
      "Content-Length": String(object.size),
      "Cache-Control": "public, max-age=3600",
      "ETag": object.httpEtag,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Robots-Tag": "noindex",
    },
  });
});

// ── Sign-in ──────────────────────────────────────────────────────────────────

app.get("/", (c) => c.json({ service: "eveconsole-services", version: c.env.SERVICE_VERSION }));

app.post("/v1/auth/eve", async (c) => {
  const body = await c.req.json<{ accessToken?: unknown }>().catch(() => null);
  if (typeof body?.accessToken !== "string" || body.accessToken.length > 16_384)
    return fail(c, 400, "bad_request", "Send the EVE access token as accessToken.");

  let who;
  try {
    who = await checkToken(body.accessToken, c.env.EVE_CLIENT_ID);
  } catch {
    return fail(c, 502, "eve_unavailable", "EVE's sign-in keys could not be read. Try again shortly.");
  }
  if (who === "has_scopes") return fail(c, 400, "token_has_scopes", "Sign-in needs a token with no scopes.");
  if (who === "invalid") return fail(c, 401, "invalid_token", "This EVE token could not be verified.");

  const result = await signIn(c.env.DB, who);
  if (result === "banned") return fail(c, 403, "banned", "This character may not use this service.");

  return c.json({
    key: result.key,
    character: { id: who.characterId, name: who.name },
    limits: limits(c.env),
    usage: await usage(c.env.DB, who.characterId),
  });
});

app.post("/v1/auth/sign-out", requireKey, async (c) => {
  await c.env.DB.prepare(`DELETE FROM api_keys WHERE key_hash = ?1`).bind(c.get("caller").keyHash).run();
  return c.json({ signedOut: true });
});

app.get("/v1/me", requireKey, async (c) => {
  const caller = c.get("caller");
  return c.json({
    character: { id: caller.characterId, name: caller.characterName },
    limits: limits(c.env),
    usage: await usage(c.env.DB, caller.characterId),
  });
});

// ── Images ───────────────────────────────────────────────────────────────────

app.post("/v1/images", requireKey, async (c) => {
  const caller = c.get("caller");
  const cap = limits(c.env);

  const asked = c.req.query("expiresInDays");
  const days = asked === undefined ? cap.maxExpiresInDays : Number(asked);
  if (!Number.isInteger(days) || days < 1 || days > cap.maxExpiresInDays)
    return fail(c, 400, "bad_expiry", `expiresInDays must be a whole number from 1 to ${cap.maxExpiresInDays}.`);

  const bytes = await readCapped(c.req.raw, cap.maxImageBytes);
  if (bytes === "too_large")
    return fail(c, 413, "image_too_large", `An image can be at most ${cap.maxImageBytes} bytes.`, { maxImageBytes: cap.maxImageBytes });
  if (bytes.length === 0) return fail(c, 400, "bad_request", "Send the image as the request body.");

  const info = inspectImage(bytes);
  if (!info) return fail(c, 415, "not_an_image", "Only PNG and JPEG images can be uploaded.");

  const stored = await storeImage(c.env.DB, c.env.IMAGES, caller.characterId, bytes, info, days, cap);
  if (stored === "daily_limit" || stored === "storage_limit") {
    const now = await usage(c.env.DB, caller.characterId);
    if (stored === "daily_limit") {
      c.header("Retry-After", String(secondsToNextUtcDay()));
      return fail(c, 429, "daily_limit", `At most ${cap.maxUploadsPerDay} uploads a day.`, { limits: cap, usage: now });
    }
    return fail(c, 409, "storage_limit", "This image would go over the storage limit. Delete some images first.", { limits: cap, usage: now });
  }

  return c.json({ ...shown(c, stored), usage: await usage(c.env.DB, caller.characterId) }, 201);
});

app.get("/v1/images", requireKey, async (c) => {
  const caller = c.get("caller");
  const asked = Number(c.req.query("limit") ?? 100);
  const limit = Number.isInteger(asked) && asked >= 1 ? Math.min(asked, MAX_LIST_PAGE) : 100;

  const page = await listImages(c.env.DB, caller.characterId, limit, c.req.query("cursor") ?? null);
  return c.json({
    images: page.images.map((i) => shown(c, i)),
    nextCursor: page.nextCursor,
    limits: limits(c.env),
    usage: await usage(c.env.DB, caller.characterId),
  });
});

app.post("/v1/images/delete", requireKey, async (c) => {
  const caller = c.get("caller");
  const body = await c.req.json<{ ids?: unknown }>().catch(() => null);
  const ids = body?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_DELETE_IDS || !ids.every((i) => typeof i === "string" && IMAGE_ID.test(i)))
    return fail(c, 400, "bad_request", `Send ids: from 1 to ${MAX_DELETE_IDS} image ids.`);

  const result = await deleteImages(c.env.DB, c.env.IMAGES, caller.characterId, ids as string[]);
  return c.json({ ...result, usage: await usage(c.env.DB, caller.characterId) });
});

app.route("/v1/admin", admin);

// ── Presence: the app saying it is running ───────────────────────────────────

app.post("/v1/presence", requireKey, async (c) => {
  const sent = await readJson(c, 1000);
  const version = typeof sent?.version === "string" && /^[\w.+-]{1,40}$/.test(sent.version) ? sent.version : "";
  await seen(c.env, c.get("caller").characterId, version);
  return c.json({ nextInSeconds: presenceSeconds(c.env) });
});

// ⚠️ After every other /v1 route: this one asks for a key on all it is given.
app.route("/v1", community);

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "server_error", message: "Something went wrong on the site." }, 500);
});

app.notFound((c) => c.json({ error: "not_found", message: "Not found." }, 404));

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async () => {
      await purgeExpired(env.DB, env.IMAGES);
      await purgeRemoved(env.DB);
      await endBans(env.DB);
    })());
  },
};

export { app };
