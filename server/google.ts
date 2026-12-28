/** What Sign in with Google needs: checks the ID token an Android phone's Credential Manager gives. */

import { verifiedEmail, verifyIdentityToken, type IdentityToken, type TokenIssuer, type TokenOptions } from "./identity-token.ts";

const GOOGLE_TOKENS: TokenIssuer = {
  name: "Google",
  code: "google",
  keys: "https://www.googleapis.com/oauth2/v3/certs",
  issuers: ["https://accounts.google.com", "accounts.google.com"],
};

export interface GoogleIdentity {
  /** Google's stable ID for this person: match accounts by it, never by email. */
  sub: string;
  /**
   * An address that is theirs today, or null. Google runs Gmail and its Workspace domains. It checked any other address
   * only once, and that address may have changed hands since.
   * https://developers.google.com/identity/gsi/web/guides/verify-google-id-token
   */
  email: string | null;
}

/** `clientIds` is the web client ID the app asks with (`setServerClientId`). The app gives Google the nonce's SHA-256. */
export async function verifyGoogleIdentity(input: IdentityToken, options: TokenOptions): Promise<GoogleIdentity> {
  const claims = await verifyIdentityToken(GOOGLE_TOKENS, input, options);
  const email = verifiedEmail(claims);
  const theirs = email && (/@gmail\.com$/i.test(email) || (typeof claims.hd === "string" && claims.hd !== ""));
  return { sub: claims.sub, email: theirs ? email : null };
}
