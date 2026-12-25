// What may be posted: the shape of each type, checked here because nothing after this looks again.

import type { Limits } from "./env";

export const SUBJECT_KINDS = ["type", "system", "constellation", "region", "station"] as const;
export type SubjectKind = typeof SUBJECT_KINDS[number];
export interface Subject { kind: SubjectKind; id: number }

export const DOCUMENT_TYPES = ["article", "fit", "layout"] as const;
export type DocumentType = typeof DOCUMENT_TYPES[number];

// ⚠️ EVE's id ranges. A player's structure has an id far above these, and is refused on purpose:
// a comment on one would tell every reader that it exists.
const RANGES: Record<SubjectKind, [number, number]> = {
  type: [1, 9_999_999],
  region: [10_000_000, 19_999_999],
  constellation: [20_000_000, 29_999_999],
  system: [30_000_000, 39_999_999],
  station: [60_000_000, 69_999_999],
};

export function subjectOf(kind: unknown, id: unknown): Subject | null {
  if (typeof kind !== "string" || !(SUBJECT_KINDS as readonly string[]).includes(kind)) return null;
  const n = typeof id === "string" && /^\d{1,10}$/.test(id) ? Number(id) : id;
  if (typeof n !== "number" || !Number.isInteger(n)) return null;
  const [low, high] = RANGES[kind as SubjectKind];
  return n >= low && n <= high ? { kind: kind as SubjectKind, id: n } : null;
}

/** "type:587", as a query says it. */
export function parseSubject(text: string | undefined): Subject | null {
  const [kind, id, rest] = (text ?? "").split(":");
  return rest === undefined ? subjectOf(kind, id) : null;
}

/** The subjects of a document, each once, or null when one is wrong or there are too many. */
export function subjectsOf(value: unknown, most: number): Subject[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > most) return null;
  const found = new Map<string, Subject>();
  for (const v of value) {
    const s = subjectOf((v as Subject | null)?.kind, (v as Subject | null)?.id);
    if (!s) return null;
    found.set(`${s.kind}:${s.id}`, s);
  }
  return [...found.values()];
}

export function tagsOf(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) return null;
  const tags = new Set<string>();
  for (const v of value) {
    if (typeof v !== "string") return null;
    const tag = clean(v).replace(/\s+/g, " ").toLowerCase();
    if (tag.length === 0 || tag.length > 30) return null;
    tags.add(tag);
  }
  return [...tags];
}

/** Text without what cannot be seen: control characters, and the marks that make text read in
 *  another order than it is written in. */
export function clean(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .trim();
}

export interface Refusal { error: string; message: string }
export const refused = (v: unknown): v is Refusal => typeof v === "object" && v !== null && "error" in v;

const links = (text: string): number => (text.match(/https?:\/\//gi) ?? []).length;

export function commentBody(value: unknown, cap: Limits): string | Refusal {
  if (typeof value !== "string") return { error: "bad_request", message: "Send the comment as body." };
  const body = clean(value);
  if (body.length === 0) return { error: "empty", message: "There is nothing in it." };
  if (body.length > cap.maxCommentLength)
    return { error: "too_long", message: `A comment can be at most ${cap.maxCommentLength} characters.` };
  if (links(body) > cap.maxCommentLinks)
    return { error: "too_many_links", message: `A comment can hold at most ${cap.maxCommentLinks} links.` };
  return body;
}

export function documentTitle(value: unknown): string | Refusal {
  const title = typeof value === "string" ? clean(value).replace(/\s+/g, " ") : "";
  if (title.length === 0) return { error: "no_title", message: "It needs a title." };
  if (title.length > 120) return { error: "too_long", message: "A title can be at most 120 characters." };
  return title;
}

export function documentBody(type: DocumentType, value: unknown, cap: Limits, imageHost: string): string | Refusal {
  if (typeof value !== "string") return { error: "bad_request", message: "Send the text as body." };
  const body = clean(value);
  if (body.length === 0) return { error: "empty", message: "There is nothing in it." };
  const most = type === "fit" ? cap.maxFitLength : type === "layout" ? cap.maxLayoutLength : cap.maxArticleLength;
  if (body.length > most) return { error: "too_long", message: `This can be at most ${most} characters.` };

  if (type === "fit" && !/^\[[^\],\n]+,[^\]\n]*\]/.test(body))
    return { error: "not_a_fit", message: "A fit starts with [hull, name]." };

  if (type === "layout") {
    try {
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
    } catch {
      return { error: "not_a_layout", message: "A layout is a JSON object." };
    }
  }

  if (type === "article") {
    // Pictures come from the image service, where they can be taken down, and where reading an
    // article tells no other site who is reading it.
    for (const [, address] of body.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]*)/g))
      if (!address.startsWith(`https://${imageHost}/`))
        return { error: "outside_picture", message: `Pictures must be on ${imageHost}.` };
    if (/!\[[^\]]*\]\s*\[/.test(body)) return { error: "outside_picture", message: "Give a picture its address in place." };
  }
  return body;
}
