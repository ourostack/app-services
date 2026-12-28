/**
 * What Sign in with Apple needs from outside: checks its token, and revokes it when an account is deleted. It stores
 * nothing; sign-in.ts keeps the proofs, and contact.ts has phone numbers and emails.
 */

import { base64url } from "./http.ts";
import { isYes, verifiedEmail, verifyIdentityToken, type IdentityToken, type TokenIssuer, type TokenOptions } from "./identity-token.ts";

const APPLE = "https://appleid.apple.com";
const encoder = new TextEncoder();

export interface AppleIdentity {
  /** Apple's stable ID for this person in your developer team's apps: match accounts by it, never by email. */
  sub: string;
  /** Only an address Apple marked verified. Null when Apple sent none, as it can for a returning person. */
  email: string | null;
  isPrivateEmail: boolean;
}

const APPLE_TOKENS: TokenIssuer = { name: "Apple", code: "apple", keys: `${APPLE}/auth/keys`, issuers: [APPLE] };

/** Checks the token AccountKit sends. Ignore any email or name the app sends beside it, except as a suggested display name. */
export async function verifyAppleIdentity(input: IdentityToken, options: TokenOptions): Promise<AppleIdentity> {
  const claims = await verifyIdentityToken(APPLE_TOKENS, input, options);
  const email = verifiedEmail(claims);
  return { sub: claims.sub, email, isPrivateEmail: isYes(claims.is_private_email) || /@privaterelay\.appleid\.com$/i.test(email ?? "") };
}

export interface AppleSignInKey {
  teamId: string;
  keyId: string;
  /** The .p8 file's text. */
  privateKey: string;
  clientId: string;
}

async function appleForm(path: string, key: AppleSignInKey, fields: Record<string, string>, fetcher: typeof fetch): Promise<Response> {
  const pem = key.privateKey.replace(/-----[^-]+-----|\s|\\n/g, "");
  const ec = { name: "ECDSA", namedCurve: "P-256" };
  const signing = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), (char) => char.charCodeAt(0)), ec, false, ["sign"]);
  const json = (value: object) => base64url(encoder.encode(JSON.stringify(value)));
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${json({ alg: "ES256", kid: key.keyId })}.${json({ iss: key.teamId, iat, exp: iat + 300, aud: APPLE, sub: key.clientId })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing, encoder.encode(unsigned));
  const secret = `${unsigned}.${base64url(new Uint8Array(signature))}`;
  return fetcher(`${APPLE}/auth/${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "app-services" },
    body: new URLSearchParams({ client_id: key.clientId, client_secret: secret, ...fields }).toString(),
  });
}

/**
 * Trades the authorization code from a sign-in, within five minutes, for the refresh token that deleting the account
 * needs. Null when Apple refuses it.
 */
export async function exchangeAppleCode(code: string, key: AppleSignInKey, fetcher: typeof fetch = fetch): Promise<string | null> {
  const answer = await appleForm("token", key, { grant_type: "authorization_code", code }, fetcher);
  if (!answer.ok) return null;
  return ((await answer.json()) as { refresh_token?: string }).refresh_token ?? null;
}

/** Ends the app's Sign in with Apple for this person, which Apple asks for when an account is deleted. */
export async function revokeAppleToken(refreshToken: string, key: AppleSignInKey, fetcher: typeof fetch = fetch): Promise<boolean> {
  const answer = await appleForm("revoke", key, { token: refreshToken, token_type_hint: "refresh_token" }, fetcher);
  return answer.ok;
}
