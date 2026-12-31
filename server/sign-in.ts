/**
 * Proving who somebody is, and making no account without it. A sign-in gives a proof, from Apple, Google or a code or link
 * sent to an email address or phone number. Only `signUpProof` reads one back for a new account, and `identityRows`,
 * which ties an account to its owner, takes nothing else.
 */

import { exchangeAppleCode, verifyAppleIdentity, type AppleSignInKey } from "./apple.ts";
import { canText, createSignIn, hashCode, newSecret, normalizeEmail, readContact, reportTextUsed, signInEmail, textCode, type Contact, type TextSender } from "./contact.ts";
import { addOne, later } from "./counts.ts";
import { verifyGoogleIdentity } from "./google.ts";
import { UNUSED_KEY_DAYS, type RealApp } from "./attest.ts";
import { ApiError, nowIso, onlyKeys, sha256Hex } from "./http.ts";
import { allows, clientIp, enforce, limitsOf } from "./limits.ts";

const SIGN_UP_MINUTES = 60;
/** How many codes a phone may try for one it asked for. Guessing right in five goes is a 1 in 200,000 chance. */
const CODE_TRIES = 5;

/** What an app gives. Leave out a way of signing in and it's off. */
export interface SignIn extends RealApp {
  /** The name people know, for the email and for telling an old build to update. */
  app: string;
  /** This request came from a website, so the email and a refused link talk about a browser instead of a phone. */
  browser?: boolean;
  /** Keys the hashes of codes. Keep it out of the database: a Worker secret. */
  secret?: string;
  /**
   * `linkHost` is where the emailed link goes, such as example.com. It's needed because codes stop at a daily limit, which
   * anybody can use up for somebody else. A link can't be guessed, so it still gets them in.
   */
  email?: { linkHost: string; send: (to: string, mail: { subject: string; text: string; html: string }) => Promise<unknown> } | null;
  text?: TextSender | null;
  /** The key is what deleting an account needs, to end its Sign in with Apple. */
  apple?: { clientIds: readonly string[]; key?: AppleSignInKey | null };
  google?: { clientIds: readonly string[] } | null;
}

/** Someone Apple or Google vouched for, or whoever got the code or link sent to an address or phone number. */
export interface Proof {
  kind: "apple" | "google" | Contact["kind"];
  subject: string;
  /** An address Apple or Google verified, so email finds the same account. */
  email: string | null;
  refresh_token: string | null;
}

const proofExpired = () => new ApiError(401, "proof_expired", "That sign-in ran out. Ask for a new one.");

/**
 * Emails a code and a link, or texts a code. `to` is one field, a phone number or an email address however it was typed.
 * Whether there's an account makes no difference to the answer. `linkOnly` is for builds with nowhere to type a code.
 */
export async function sendSignIn(s: SignIn, request: Request, typed: unknown, challenge: unknown, linkOnly = false): Promise<void> {
  const to = readContact(typed);
  if (!to) throw new ApiError(400, "invalid_contact", "That doesn't look like a phone number or an email address.");
  if (typeof challenge !== "string" || !/^[0-9a-f]{64}$/.test(challenge)) {
    throw new ApiError(400, "invalid_challenge", "challenge must be the SHA-256 of a secret, in hex.");
  }
  const textUnavailable = () => new ApiError(503, "text_unavailable", "Texting is taking a break. Use your email for now.");
  const emailUnavailable = () => new ApiError(503, "email_unavailable", "Email sign-in is taking a break. Try another way, or come back tomorrow.");
  if (to.kind === "phone") {
    if (!canText(to.address)) throw new ApiError(400, "cannot_text", "We can only text US and Canadian numbers so far. Use your email.");
    if (!s.text || !s.secret) throw textUnavailable();
  } else if (!s.email) {
    throw emailUnavailable();
  }

  const limits = limitsOf(s);
  const ip = clientIp(request);
  const address = await sha256Hex(to.address);
  await enforce(s.db, [
    [limits.codesPerIp, ip],
    [limits.codesPerIpBlock, clientIp(request, 48)],
    [limits.codesPerAddress, to.kind === "phone" ? address : `${address}:${ip}`],
  ]);
  if (to.kind === "phone") {
    await enforce(s.db, [
      [limits.textsPerIpDay, ip],
      [limits.codesPerAddressDay, address],
    ]);
  } else {
    await enforce(s.db, [[limits.emailsPerAddress, address]]);
  }
  if (!(await allows(s.db, [[to.kind === "phone" ? limits.textsPerDay : limits.emailsPerDay, "all"]]))) {
    console.error(`sign-in ${to.kind === "phone" ? "texts" : "emails"} reached the day's limit`);
    throw to.kind === "phone" ? textUnavailable() : emailUnavailable();
  }
  const withCode = to.kind === "phone" || (!linkOnly && !!s.secret && (await allows(s.db, [[limits.codesPerAddressDay, address], [limits.emailedCodesPerDay, "all"]])));

  const message = await createSignIn(s.secret ?? "", challenge);
  await s.db.batch([
    // One phone signs in with one address at a time, so a guess is only ever a guess at one person's code.
    s.db.prepare("DELETE FROM proofs WHERE challenge = ?1 AND subject <> ?2").bind(challenge, to.address),
    s.db
      .prepare("INSERT INTO proofs (token_hash, code_hash, kind, subject, challenge, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(message.tokenHash, withCode ? message.codeHash : null, to.kind, to.address, challenge, message.expiresAt.toISOString()),
  ]);
  if (to.kind === "phone") await textCode(s.text!, to.address, message.code);
  else await sendEmail(s, to.address, { url: `https://${s.email!.linkHost}/signin#${message.token}`, code: withCode ? message.code : undefined, browser: s.browser });
  // Codes sent against codes used: how we'd notice them going missing.
  if (withCode) later(s.exec, addOne(s.db, `${to.kind}_code_sent`));
}

async function sendEmail(s: SignIn, to: string, message: { url: string; code?: string; browser?: boolean }): Promise<void> {
  try {
    await s.email!.send(to, signInEmail(s.app, message));
  } catch (err) {
    const why = (err as { code?: string }).code ?? "unknown";
    console.error("sign-in email failed", why);
    // Cloudflare blocks an address after a spam complaint or a bounce, for good if the mailbox doesn't exist.
    if (why === "E_RECIPIENT_SUPPRESSED") throw new ApiError(400, "cannot_email", "We can't send email to that address. Check it for typos, or sign in another way.");
    throw new ApiError(502, "email_failed", "That email didn't go out. Try again.");
  }
}

/** Checks a sign-in: `{apple: {identityToken, nonce, code}}`, `{google: {idToken, nonce}}`, `{code, verifier}` or `{link, verifier}`. */
export async function prove(s: SignIn, request: Request, body: Record<string, unknown>): Promise<Proof> {
  onlyKeys(body, ["apple", "google", "code", "link", "verifier"]);
  await enforce(s.db, [[limitsOf(s).signInsPerIp, clientIp(request)]]);
  if (body.apple && typeof body.apple === "object") return appleProof(s, body.apple as Record<string, unknown>);
  if (body.google && typeof body.google === "object") return googleProof(s, body.google as Record<string, unknown>);
  if (body.code === undefined) return spendLink(s, body.link, body.verifier);
  const proof = await spendCode(s, body.code, body.verifier);
  if (proof.kind === "phone" && s.text) later(s.exec, reportTextUsed(s.text, proof.subject));
  later(s.exec, addOne(s.db, `${proof.kind}_code_used`));
  return proof;
}

async function appleProof(s: SignIn, apple: Record<string, unknown>): Promise<Proof> {
  onlyKeys(apple, ["identityToken", "nonce", "code"]);
  if (!s.apple) throw new ApiError(503, "apple_unavailable", "Sign in with Apple is taking a break. Use your email for now.");
  const identity = await verifyAppleIdentity({ identityToken: String(apple.identityToken ?? ""), rawNonce: String(apple.nonce ?? "") }, { clientIds: s.apple.clientIds });
  if (!s.apple.key) console.error("There's no Sign in with Apple key: this sign-in can't be revoked when its account goes");
  const refresh = s.apple.key && typeof apple.code === "string" ? await exchangeAppleCode(apple.code, s.apple.key).catch(() => null) : null;
  return { kind: "apple", subject: identity.sub, email: identity.isPrivateEmail ? null : normalizeEmail(identity.email), refresh_token: refresh };
}

async function googleProof(s: SignIn, google: Record<string, unknown>): Promise<Proof> {
  onlyKeys(google, ["idToken", "nonce"]);
  if (!s.google) throw new ApiError(503, "google_unavailable", "Signing in with Google is taking a break. Use your email for now.");
  const identity = await verifyGoogleIdentity({ identityToken: String(google.idToken ?? ""), rawNonce: String(google.nonce ?? "") }, { clientIds: s.google.clientIds });
  return { kind: "google", subject: identity.sub, email: normalizeEmail(identity.email), refresh_token: null };
}

/** Whether somebody else vouched for this person, and so may have told us an email address of theirs too. */
const vouched = ({ kind }: Proof) => kind === "apple" || kind === "google";

/**
 * A link works once, and only on the phone that asked for it. Otherwise someone could send you a link to their own
 * address, and tapping it would tie your account to them.
 */
async function spendLink(s: SignIn, link: unknown, verifier: unknown): Promise<Proof> {
  const refused = () => new ApiError(401, "proof_expired", `That link is used up, or ${s.browser ? "you asked for it in another browser" : "it was for another phone"}. Ask for a new one here.`);
  // A browser that never asked has no verifier to send.
  if (typeof link !== "string" || typeof verifier !== "string") throw s.browser ? refused() : proofExpired();
  const proof = await s.db
    .prepare("DELETE FROM proofs WHERE token_hash = ?1 AND challenge = ?2 AND expires_at > ?3 RETURNING kind, subject, email, refresh_token")
    .bind(await sha256Hex(link), await sha256Hex(verifier), nowIso())
    .first<Proof>();
  if (!proof) throw refused();
  return proof;
}

/**
 * A code works once, only on the phone that asked for it, and only for the first few tries. The try is counted in the
 * same transaction, before the check, so guesses sent all at once don't get more.
 */
async function spendCode(s: SignIn, code: unknown, verifier: unknown): Promise<Proof> {
  if (typeof code !== "string" || typeof verifier !== "string" || !s.secret) throw proofExpired();
  const challenge = await sha256Hex(verifier);
  const [, spent] = await s.db.batch<Proof>([
    s.db.prepare("UPDATE proofs SET tries = tries + 1 WHERE challenge = ?1").bind(challenge),
    s.db
      .prepare("DELETE FROM proofs WHERE challenge = ?1 AND code_hash = ?2 AND tries <= ?3 AND expires_at > ?4 RETURNING kind, subject, email, refresh_token")
      .bind(challenge, await hashCode(s.secret, code, challenge), CODE_TRIES, nowIso()),
  ]);
  const proof = spent?.results[0];
  if (!proof) throw new ApiError(401, "wrong_code", "That code didn't work. Check it, or send a new one.");
  return proof;
}

/** The account this proof opens, or null for somebody new. An address Apple or Google verified opens the account that has it. */
export async function accountFor(db: D1Database, proof: Proof): Promise<string | null> {
  const find = (kind: string, subject: string) => db.prepare("SELECT account_id FROM identities WHERE kind = ?1 AND subject = ?2").bind(kind, subject).first<string>("account_id");
  const known = await find(proof.kind, proof.subject);
  if (known) {
    if (proof.refresh_token) await db.prepare("UPDATE identities SET refresh_token = ?1 WHERE kind = 'apple' AND subject = ?2").bind(proof.refresh_token, proof.subject).run();
    return known;
  }
  const byEmail = vouched(proof) && proof.email ? await find("email", proof.email) : null;
  if (byEmail) await db.batch(identityRows(db, proof, byEmail));
  return byEmail;
}

/** Keeps a new person's proof for an hour, while they pick a name. Give the app what this returns. */
export async function keepProof(db: D1Database, proof: Proof): Promise<string> {
  const token = newSecret();
  await db
    .prepare("INSERT INTO proofs (token_hash, kind, subject, email, refresh_token, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(await sha256Hex(token), proof.kind, proof.subject, proof.email, proof.refresh_token, new Date(Date.now() + SIGN_UP_MINUTES * 60_000).toISOString())
    .run();
  return token;
}

/**
 * The proof a new account is made from. Without one it answers 403 and tells an old build, in plain words, to update.
 * Call it before anything is written. It leaves the proof, so picking a taken name doesn't cost a new sign-in, and
 * `identityRows` spends it.
 */
export async function signUpProof(s: Pick<SignIn, "app" | "db" | "limits">, request: Request, token: unknown): Promise<Proof> {
  if (token === undefined || token === null) throw new ApiError(403, "update_app", `Update ${s.app} to make an account. You sign in first now.`);
  await enforce(s.db, [[limitsOf(s).accountsPerIp, clientIp(request)]]);
  if (typeof token !== "string") throw proofExpired();
  const proof = await s.db
    .prepare("SELECT kind, subject, email, refresh_token FROM proofs WHERE token_hash = ?1 AND challenge IS NULL AND expires_at > ?2")
    .bind(await sha256Hex(token), nowIso())
    .first<Proof>();
  if (!proof) throw proofExpired();
  return proof;
}

/**
 * Makes a proof this account's way in, and spends it. Run these in the same batch that makes the account, so there's
 * never one without the other. An address Apple or Google verified opens the same account by email.
 */
export function identityRows(db: D1Database, proof: Proof, accountId: string): D1PreparedStatement[] {
  const insert = "INTO identities (kind, subject, account_id, refresh_token, created_at) VALUES (?1, ?2, ?3, ?4, ?5)";
  const rows = [db.prepare(`INSERT ${insert}`).bind(proof.kind, proof.subject, accountId, proof.refresh_token, nowIso())];
  if (vouched(proof) && proof.email) {
    rows.push(db.prepare(`INSERT OR IGNORE ${insert}`).bind("email", proof.email, accountId, null, nowIso()));
  }
  rows.push(db.prepare("DELETE FROM proofs WHERE kind = ?1 AND subject = ?2").bind(proof.kind, proof.subject));
  return rows;
}

/** What `identityRows` fails with when the person already has an account, as when they press the button twice. */
export const alreadyHasAccount = (err: unknown): boolean => String(err).includes("UNIQUE constraint failed: identities.");

/** Deletes what has run out. Run it from the Worker's `scheduled`. A `KeyStore` of your own clears its own. */
export function clearExpired({ db, keys }: Pick<RealApp, "db" | "keys">): D1PreparedStatement[] {
  const rows = [
    db.prepare("DELETE FROM proofs WHERE expires_at < ?1").bind(nowIso()),
    db.prepare("DELETE FROM rate_limits WHERE expires_at < ?1").bind(Math.floor(Date.now() / 1000)),
  ];
  if (keys) return rows;
  return [
    ...rows,
    db.prepare("DELETE FROM app_challenges WHERE expires_at < ?1").bind(nowIso()),
    db.prepare("DELETE FROM app_keys WHERE used_on < ?1").bind(new Date(Date.now() - UNUSED_KEY_DAYS * 86_400_000).toISOString().slice(0, 10)),
  ];
}
