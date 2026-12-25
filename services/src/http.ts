import type { Context } from "hono";
import type { AppEnv } from "./env";

/** A refusal: a code the app has words for, and a sentence in English for anything else. */
export const fail = (
  c: Context<AppEnv>, status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 502, error: string, message: string, extra: object = {},
) => c.json({ error, message, ...extra }, status);

/** The JSON body, or null when it is not a JSON object or is over the size. */
export async function readJson(c: Context<AppEnv>, max: number): Promise<Record<string, unknown> | null> {
  const bytes = await readCapped(c.req.raw, max);
  if (bytes === "too_large") return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The body, stopping as soon as it passes the limit rather than holding all of it first. */
export async function readCapped(request: Request, max: number): Promise<Uint8Array | "too_large"> {
  if (Number(request.headers.get("Content-Length") ?? 0) > max) return "too_large";
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      return "too_large";
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

export function secondsToNextUtcDay(): number {
  const now = new Date();
  return Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000);
}

/** A page size asked for, held between 1 and the most. */
export function pageSize(asked: string | undefined, usual: number, most: number): number {
  const n = Number(asked ?? usual);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, most) : usual;
}
