// What the tests share: EVE sign-ins signed for real, and a call that checks its answer.

import { beforeAll, expect, vi } from "vitest";
import { env } from "cloudflare:test";
import { Validator } from "@cfworker/json-schema";
import { parse } from "yaml";
import openapi from "../openapi.yaml?raw";
import { app } from "../src/index";

export const API = "https://api.test";
export const IMG = "https://img.test";
export const ADMIN = { Authorization: "Bearer test-admin-token-do-not-use" };

// ── A real signature, checked the real way: only the fetch of EVE's keys is faked ──

export let rsa: CryptoKeyPair;
export let es: CryptoKeyPair;
export let wrong: CryptoKeyPair;

export const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const b64b = (b: ArrayBuffer) => b64(String.fromCharCode(...new Uint8Array(b)));

export async function jwt(claims: object, opts: { kid?: string; alg?: "RS256" | "ES256"; signer?: CryptoKey } = {}): Promise<string> {
  const alg = opts.alg ?? "RS256";
  const head = b64(JSON.stringify({ alg, kid: opts.kid ?? (alg === "RS256" ? "rsa-key" : "ec-key"), typ: "JWT" }));
  const body = b64(JSON.stringify(claims));
  const data = new TextEncoder().encode(`${head}.${body}`);
  const key = opts.signer ?? (alg === "RS256" ? rsa.privateKey : es.privateKey);
  const sig = alg === "RS256"
    ? await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, data)
    : await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data);
  return `${head}.${body}.${b64b(sig)}`;
}

export const claimsFor = (id: number, over: object = {}) => ({
  sub: `CHARACTER:EVE:${id}`,
  name: `Pilot ${id}`,
  owner: `owner-${id}`,
  iss: "https://login.eveonline.com",
  aud: ["test-client", "EVE Online"],
  exp: Math.floor(Date.now() / 1000) + 600,
  ...over,
});

beforeAll(async () => {
  rsa = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  es = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  wrong = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const rsaJwk = await crypto.subtle.exportKey("jwk", rsa.publicKey) as JsonWebKey;
  const esJwk = await crypto.subtle.exportKey("jwk", es.publicKey) as JsonWebKey;

  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://login.eveonline.com/oauth/jwks")
      return Response.json({ keys: [{ ...rsaJwk, kid: "rsa-key", alg: "RS256" }, { ...esJwk, kid: "ec-key", alg: "ES256" }] });
    return real(input, init);
  });
});

// ── openapi.yaml ──────────────────────────────────────────────────────────────

export const spec = parse(openapi) as { paths: Record<string, Record<string, any>>; components: any };

export const SEGMENT = "[^/]+";
export const paths = Object.keys(spec.paths)
  .sort((a, b) => a.split("{").length - b.split("{").length)          // /content/mine before /content/{id}
  .map((path) => ({ path, match: new RegExp(`^${path.replace(/\{\w+\}/g, SEGMENT)}$`) }));

/** The calls the tests have made, as "GET /v1/me 200". */
export const CALLED = new Set<string>();

export async function meetsSpec(url: URL, method: string, answer: Response): Promise<void> {
  if (url.origin !== API || !url.pathname.startsWith("/v1/") || url.pathname.startsWith("/v1/admin/")) return;
  const found = paths.find((p) => p.match.test(url.pathname));
  const call = found && spec.paths[found.path][method.toLowerCase()];
  if (!call) throw new Error(`${method} ${url.pathname} is not in openapi.yaml`);

  let given = call.responses[String(answer.status)];
  if (!given) throw new Error(`${method} ${found.path} answered ${answer.status}, which openapi.yaml does not list`);
  if (given.$ref) given = spec.components.responses[given.$ref.split("/").pop()];
  const schema = given.content["application/json"].schema;

  const check = new Validator({ components: spec.components, ...schema }, "2020-12", false).validate(await answer.json());
  if (!check.valid)
    throw new Error(`${method} ${found.path} ${answer.status} is not as openapi.yaml says: ${check.errors.map((e) => `${e.instanceLocation} ${e.error}`).join("; ")}`);
  CALLED.add(`${method} ${found.path}`);
}

/** Every call openapi.yaml describes, in the same form as CALLED. */
export const DESCRIBED = Object.entries(spec.paths).flatMap(([path, calls]) =>
  Object.keys(calls).filter((m) => m !== "parameters").map((m) => `${m.toUpperCase()} ${path}`));

// ── Calls ─────────────────────────────────────────────────────────────────────

/** Calls the service, and holds the answer to openapi.yaml: every test here is a contract test too. */
export async function call(url: string, init: RequestInit = {}): Promise<Response> {
  const answer = await app.request(url, init, env);
  await meetsSpec(new URL(url), init.method ?? "GET", answer.clone());
  return answer;
}

export async function signedIn(id: number): Promise<string> {
  const r = await call(`${API}/v1/auth/eve`, { method: "POST", body: JSON.stringify({ accessToken: await jwt(claimsFor(id)) }) });
  expect(r.status).toBe(200);
  return (await r.json<{ key: string }>()).key;
}

export const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

export const signInStatus = async (token: string) =>
  (await call(`${API}/v1/auth/eve`, { method: "POST", body: JSON.stringify({ accessToken: token }) })).status;
