/** Checks the signed token that Apple or Google gives an app when somebody signs in. */

import { ApiError, sha256Hex } from "./http.ts";

/** Who signs the tokens: where their public keys are, and what they call themselves. */
export interface TokenIssuer {
  name: string;
  /** Starts the error code for when their keys can't be fetched, such as `apple_unavailable`. */
  code: string;
  keys: string;
  issuers: readonly string[];
}

export interface IdentityToken {
  identityToken: string;
  /** What the app made up for this sign-in. The token carries its SHA-256 in hex. */
  rawNonce: string;
}

export interface TokenOptions {
  clientIds: readonly string[];
  fetcher?: typeof fetch;
  now?: Date;
}

export type Claims = Record<string, unknown> & { sub: string };

interface Jwk extends JsonWebKey {
  kid?: string;
}

const encoder = new TextEncoder();

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
}

function readPart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const isYes = (value: unknown) => value === true || value === "true";

/** Only an address the issuer marked verified. */
export const verifiedEmail = ({ email, email_verified }: Claims): string | null => (typeof email === "string" && isYes(email_verified) && email.trim()) || null;

/** Checks the signature, the issuer, your app's client IDs, the expiry and the nonce, and gives what the token says. */
export async function verifyIdentityToken(issuer: TokenIssuer, input: IdentityToken, options: TokenOptions): Promise<Claims> {
  // The code says why; the words are for the person.
  const refuse = (code: string, status = 401) => new ApiError(status, code, `${issuer.name}'s sign-in didn't check out. Try again.`);
  const [head = "", body = "", signature = "", ...extra] = input.identityToken.split(".");
  if (extra.length) throw refuse("invalid_identity_token", 400);
  if (!input.rawNonce.trim()) throw refuse("invalid_nonce", 400);
  const [header, claims] = [readPart(head), readPart(body)];
  if (!header || !claims) throw refuse("invalid_identity_token", 400);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw refuse("invalid_identity_token");

  // Apple's key server has refused requests with no User-Agent, and workerd sends none of its own.
  const headers = { accept: "application/json", "user-agent": "app-services" };
  const answer = await (options.fetcher ?? fetch)(issuer.keys, { headers }).catch(() => null);
  if (!answer?.ok) throw new ApiError(502, `${issuer.code}_unavailable`, `${issuer.name} isn't answering. Try again in a minute.`);
  const { keys = [] } = (await answer.json()) as { keys?: Jwk[] };
  const jwk = keys.find((key) => key.kid === header.kid && key.kty === "RSA");
  if (!jwk) throw refuse("invalid_identity_token");

  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, algorithm, false, ["verify"]);
  let signed = false;
  try {
    signed = await crypto.subtle.verify(algorithm.name, key, fromBase64Url(signature), encoder.encode(`${head}.${body}`));
  } catch {
    // A signature that isn't base64 is a bad signature.
  }
  if (!signed) throw refuse("invalid_identity_token");

  const now = (options.now ?? new Date()).getTime() / 1000;
  if (!issuer.issuers.includes(claims.iss as string)) throw refuse("invalid_issuer");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.some((aud) => options.clientIds.includes(aud as string))) throw refuse("invalid_audience");
  if (typeof claims.exp !== "number" || claims.exp <= now) throw refuse("expired_identity_token");
  if (typeof claims.iat === "number" && claims.iat > now + 300) throw refuse("invalid_identity_token");
  if (claims.nonce !== (await sha256Hex(input.rawNonce))) throw refuse("invalid_nonce");
  if (typeof claims.sub !== "string" || !claims.sub) throw refuse("invalid_identity_token");
  return claims as Claims;
}
