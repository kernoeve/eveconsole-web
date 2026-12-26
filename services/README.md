# EVE Console services

The calls the EVE Console app makes on eveconsole.com: signing in with an EVE character, comments and shared documents, and hosting images so a Slack incoming webhook can show them. A webhook can only show an image at a public URL, and it cannot carry a file.

There is no website here and no upload page. It is a Cloudflare Worker with D1 for the records and R2 for the images, deployed apart from the homepage in the folder above.

| Address | What it does |
|---|---|
| `api.eveconsole.com` | The calls below |
| `img.eveconsole.com` | Serves stored images and nothing else |

## Signing in

Signing in is optional in the app, and the services are unavailable until it is done. It belongs to the app's database, not to one machine: every client on that database shares one character and one key.

1. The app runs the EVE sign-in itself, with PKCE, using an EVE application that has no scopes.
2. It sends the access token to `POST /v1/auth/eve`. The token is checked against EVE's published keys and thrown away. A token issued to another application, or one carrying scopes, is refused.
3. The answer holds a key. It stands for that character until signed out, and only its hash is stored here. It has no end date. When a character has changed hands, the new owner's first sign-in ends every key the old one had.

Every other call sends `Authorization: Bearer <key>`.

## Calls

[openapi.yaml](openapi.yaml) describes every call the app makes, and the tests hold every answer to it. In short:

| Call | What it does |
|---|---|
| `POST /v1/auth/eve` `{"accessToken": "…"}` | Signs in. Answers `key`, `character`, `limits`, `usage` |
| `POST /v1/auth/sign-out` | Ends this key. The character's images stay |
| `GET /v1/me` | `character`, `limits`, `usage` |
| `POST /v1/images?expiresInDays=30` | Uploads the request body. Answers `201` with the image's fields below and `usage` |
| `GET /v1/images?limit=100&cursor=…` | This character's active images, newest first, with `nextCursor`, `limits`, `usage` |
| `POST /v1/images/delete` `{"ids": ["…"]}` | Deletes up to 90 of this character's images. Answers `deleted`, `notFound`, `usage` |
| `POST /v1/presence` `{"version": "…"}` | Says the app is running. Answers `nextInSeconds` |
| `GET /v1/subjects/{kind}` | Every subject of a kind that has anything, with how many comments and documents |
| `GET /v1/comments?subject=type:587` | The comments on one subject, newest first |
| `POST /v1/comments`, `PUT` and `DELETE /v1/comments/{id}` | Posts, changes and removes the character's own |
| `GET /v1/documents?type=&subject=&author=&tag=&q=` | Shared articles, fits and layouts, without their text |
| `GET`, `PUT`, `DELETE /v1/documents/{id}`, `POST /v1/documents` | One document with its text, and the character's own |
| `POST /v1/content/{id}/report` | Puts somebody else's comment or document in the review queue |
| `DELETE /v1/content/mine` | Removes everything the character has posted |

An image's fields are `id`, `url`, `type`, `size`, `width`, `height`, `createdAt` and `expiresAt`.

`usage` is `storedBytes`, `activeImages` and `uploadsToday`. `limits` is `maxImageBytes`, `maxStoredBytes`, `maxUploadsPerDay` and `maxExpiresInDays`.

A refusal answers `{"error": "<code>", "message": "…"}`:

| Status | Code | Meaning |
|---|---|---|
| 400 | `bad_request`, `bad_expiry`, `token_has_scopes`, `bad_subject`, `empty`, `too_long`, `too_many_links`, `no_title`, `bad_tags`, `not_a_fit`, `not_a_layout`, `outside_picture`, `own_content` | The request is wrong |
| 401 | `not_signed_in`, `invalid_token` | Sign in, or sign in again |
| 403 | `banned` | This character may not use the service |
| 404 | `not_found` | Not there, removed, or not this character's to change |
| 409 | `storage_limit` | Delete some images first. Carries `limits` and `usage` |
| 409 | `changed` | Edited somewhere else since it was read |
| 413 | `image_too_large` | Over the size limit |
| 415 | `not_an_image` | Not a real PNG or JPEG |
| 429 | `daily_limit` | Over one of the day's limits, with `Retry-After`. Deleting does not give any back |
| 502 | `eve_unavailable` | EVE's keys could not be read. Try again |

## Limits

Per character, set in `wrangler.jsonc`:

- 5 MB an image
- 100 MB held at once
- 50 uploads a UTC day
- 365 days at most before an image expires, which is also the default
- 50 comments, 20 documents, 100 edits and 20 reports a UTC day
- 2,000 characters and 3 links a comment; 50,000 characters an article

Any EVE character may sign in, and characters are free to create, so signing in gives tracking rather than a gate. The limits and bans do that job.

## Images

- **PNG and JPEG only,** judged from the bytes. The stored type comes from there, never from the request, and images are served with `nosniff` and a sandbox policy so a browser treats them only as pictures. A Worker cannot decode an image, so this checks the file's structure rather than its pixels.
- **URLs are public** to anyone who has one. The address holds 128 random bits, so it cannot be guessed.
- **Expiry:** an image stops being served the moment it expires, and a daily job deletes it. Expired images do not count against the limit.

## Comments and documents

- **A subject is an EVE id with its kind:** an item type, a system, a constellation, a region or an NPC station. A player's structure is refused, since a comment on one would tell every reader it exists.
- **Public means everyone signed in.** Reading needs a sign-in as well. Visibility is a column from the start, so narrower audiences can come later.
- **One table holds every type,** so removing, reporting and banning are written once.
- **An edit keeps the text it replaced.** A report names the version it was about.
- **Removed is a mark first.** What its author removed is deleted for good after 30 days, unless a report on it is still open. What an admin or a ban removed is kept as the record of why.
- **A report removes nothing by itself,** or a few characters could silence anyone. It waits for a decision.
- **An article's pictures come from the image service only,** so they can be taken down, and so that opening an article tells no other site who is reading.
- Search is by words in the title. D1 has full-text tables, but a database holding one cannot be exported.

## Presence

A running app calls `POST /v1/presence` and is told when to call again. It is for the admin's list only; no character is ever told about another.

⚠️ Each is a row written, and D1 meters those for the whole account, the store sites included. `PRESENCE_SECONDS` sets the interval without a new release of the app.

## Admin calls

These need `Authorization: Bearer <ADMIN_TOKEN>`. Without it they answer as if they did not exist. The admin tool, a site of its own, is what calls them.

| Call | What it does |
|---|---|
| `GET /v1/admin/stats` | Totals: characters, online, banned, waiting reports, posts, images |
| `GET /v1/admin/characters?q=&show=&sort=&cursor=` | Who has signed in. `show` is `online`, `banned`, `noted` or `reported`; `sort` is `seen`, `name` or `first`, and `order` `asc` or `desc` |
| `GET /v1/admin/characters/{id}` | One character, with their images and what was decided about them |
| `PUT /v1/admin/characters/{id}/note` `{"note": "…"}` | Keeps a note. The character is never sent it |
| `POST /v1/admin/characters/{id}/ban` `{"reason": "…", "until": "…"}` | Ends their keys, takes down their posts, deletes their images and refuses new sign-ins, until a time or, with `null`, for good. When the time is up the posts come back within the day. Again on a banned character changes the reason and the end |
| `POST /v1/admin/characters/{id}/unban` | Lifts the ban and puts the posts back. The images are gone |
| `GET /v1/admin/reports` | What is waiting for a decision, the longest wait first |
| `GET /v1/admin/content?type=&state=&author=&q=&cursor=` | Everything posted. `state` is `live`, `removed` or `all` |
| `GET /v1/admin/content/{id}` | One piece, with its reports and earlier versions |
| `POST /v1/admin/content/{id}/dismiss` | Closes its reports and leaves it up |
| `POST /v1/admin/content/{id}/take-down` `{"reason": "…"}` | Removes it and upholds its reports |
| `POST /v1/admin/content/{id}/restore` | Puts back what an admin or a ban removed |
| `GET /v1/admin/images/{id}`, `POST …/take-down` | Who uploaded an image, and removing it |
| `GET /v1/admin/log?before=` | Every admin action, newest first; `nextBefore` is where the next page starts |

## Setting it up

Run these from this folder. ⚠️ The config has to stay `wrangler.jsonc`; the note at the top of it says why.

1. Register an EVE application at [developers.eveonline.com](https://developers.eveonline.com/applications) with no scopes. Put its Client ID in `EVE_CLIENT_ID`.
2. `npx wrangler d1 create eveconsole-services`, and put the id in `database_id`.
3. `npx wrangler r2 bucket create eveconsole-images`
4. `npx wrangler r2 bucket lifecycle add eveconsole-images expire-all --expire-days 366` as a backstop behind the daily job.
5. `npx wrangler secret put ADMIN_TOKEN`, with a long random value.
6. `npm run deploy`. It applies the [migrations](migrations) and then deploys.

A change to the tables is a new file in `migrations/`. ⚠️ Never edit one that has been deployed: D1 runs each once.

## Checking it

```bash
npm ci
npm run typecheck
npm test
```

The tests run in the Workers runtime against local D1 and R2, with the real migrations. Tokens are signed with real keys and checked the real way; only the fetch of EVE's key set is faked.
