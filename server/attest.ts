import { verifyAssertion, verifyAttestation } from "node-app-attest";
import { ApiError, base64url, json, nowIso, onlyKeys, readJson } from "./http.ts";
import { addOne, later, type Later } from "./counts.ts";
import { clientIp, enforce, limitsOf, type SignInLimits } from "./limits.ts";

/**
 * Apple's App Attest: is a request from our app on a real phone?
 * https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server
 */

/** Where phones' keys and the challenges they sign are kept. `d1Keys` uses the template's tables. Your own has to delete old ones itself. */
export interface KeyStore {
  addChallenge(challenge: string, expiresAt: string): Promise<unknown>;
  /** Takes the challenge away. True only for the first to ask, and only before it ran out. */
  spendChallenge(challenge: string, now: string): Promise<boolean>;
  /** Keeps the first public key given for an ID. */
  addKey(id: string, publicKey: string, day: string): Promise<unknown>;
  publicKey(id: string): Promise<string | null>;
  keyUsed(id: string, day: string): Promise<unknown>;
}

export const d1Keys = (db: D1Database): KeyStore => ({
  addChallenge: (challenge, expiresAt) => db.prepare("INSERT INTO app_challenges (challenge, expires_at) VALUES (?1, ?2)").bind(challenge, expiresAt).run(),
  spendChallenge: async (challenge, now) => (await db.prepare("DELETE FROM app_challenges WHERE challenge = ?1 AND expires_at > ?2").bind(challenge, now).run()).meta.changes === 1,
  addKey: (id, publicKey, day) => db.prepare("INSERT INTO app_keys (key_id, public_key, used_on) VALUES (?1, ?2, ?3) ON CONFLICT(key_id) DO NOTHING").bind(id, publicKey, day).run(),
  publicKey: (id) => db.prepare("SELECT public_key FROM app_keys WHERE key_id = ?1").bind(id).first<string>("public_key"),
  keyUsed: (id, day) => db.prepare("UPDATE app_keys SET used_on = ?2 WHERE key_id = ?1").bind(id, day).run(),
});

/** What an app gives. A `SignIn` has all of it. */
export interface RealApp {
  db: D1Database;
  exec: Later;
  /** The team and bundle ID, such as TEAM123456.com.example.app. */
  appId?: string;
  limits?: Partial<SignInLimits>;
  /** Leave it out for the template's tables in `db`. */
  keys?: KeyStore;
}

export const PROOF_HEADER = "x-app-proof";

/** Why the app says it has no proof: a device that can't make one, Apple or us not answering, Apple or us saying no, or taking too long. */
const NO_PROOF = ["unsupported", "unavailable", "failed", "late"] as const;

/** Where the app got to, and what stopped it. It may say so after the word, such as `failed attest_invalid_key` or `late attest`. */
const STEPS = ["challenge", "make", "attest", "keep", "sign"];
const CAUSES = ["unknown_system_failure", "feature_unsupported", "invalid_input", "invalid_key", "server_unavailable", "unreachable", "refused", "other"];
const REASONS = new Set(STEPS.flatMap((step) => [step, ...CAUSES.map((cause) => `${step}_${cause}`)]));

function withoutProof(header: string | null): { said: (typeof NO_PROOF)[number]; why?: string } | undefined {
  const [word, ...rest] = (header ?? "").split(" ");
  const said = NO_PROOF.find((one) => one === word);
  if (!said || !rest.length) return said && { said };
  const why = rest.join(" ");
  // A newer app may know a reason we don't. Never count its own words: a script can send any.
  return { said, why: REASONS.has(why) ? why : "other" };
}

/**
 * `unknown` is a key we don't have, so the app should make another. `missing` is no header: an older build, or a script.
 * `error` is a fault of ours.
 */
export type Proven = "ok" | "missing" | "wrong" | "replayed" | "unknown" | "error" | (typeof NO_PROOF)[number];

const CHALLENGE_MS = 10 * 60_000;
export const UNUSED_KEY_DAYS = 90;

const today = () => nowIso().slice(0, 10);

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

function appIds({ appId: id = "" }: RealApp): { teamIdentifier: string; bundleIdentifier: string } {
  const dot = id.indexOf(".");
  if (dot < 1) throw new Error("appId isn't set");
  return { teamIdentifier: id.slice(0, dot), bundleIdentifier: id.slice(dot + 1) };
}

const keysOf = (app: RealApp): KeyStore => app.keys ?? d1Keys(app.db);

/** The route the phone gets a challenge from. */
export async function postChallenge(app: RealApp, request: Request): Promise<Response> {
  await enforce(app.db, [[limitsOf(app).challengesPerIp, clientIp(request)]]);
  const challenge = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await keysOf(app).addChallenge(challenge, new Date(Date.now() + CHALLENGE_MS).toISOString());
  return json({ challenge, seconds: CHALLENGE_MS / 1000 }, 201);
}

/** Keeps a phone's key once Apple's certificate shows our app made it. Counts `proof_key_ok` and `proof_key_wrong`. */
export async function postKey(app: RealApp, request: Request): Promise<Response> {
  try {
    const response = await keepKey(app, request);
    later(app.exec, addOne(app.db, "proof_key_ok"));
    return response;
  } catch (err) {
    if (err instanceof ApiError && err.code === "invalid_attestation") later(app.exec, addOne(app.db, "proof_key_wrong"));
    throw err;
  }
}

async function keepKey(app: RealApp, request: Request): Promise<Response> {
  const body = await readJson(request);
  onlyKeys(body, ["key", "challenge", "attestation"]);
  const { key, challenge, attestation } = body;
  await enforce(app.db, [[limitsOf(app).appKeysPerIp, clientIp(request)]]);
  const refused = new ApiError(400, "invalid_attestation", "That key isn't from our app.");
  if (typeof key !== "string" || typeof challenge !== "string" || typeof attestation !== "string" || attestation.length > 20_000) throw refused;
  const keys = keysOf(app);
  if (!(await keys.spendChallenge(challenge, nowIso()))) throw refused;
  const ids = appIds(app);
  let publicKey: string;
  try {
    ({ publicKey } = verifyAttestation({ attestation: bytes(attestation), challenge, keyId: key, ...ids }));
  } catch (err) {
    console.warn("attestation refused:", (err as Error).message);
    throw refused;
  }
  await keys.addKey(key, publicKey, today());
  return json({ ok: true }, 201);
}

/** What the app signs: the challenge, and the request it goes with. */
export async function signedText(challenge: string, method: string, path: string, body: ArrayBuffer): Promise<string> {
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", body))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return [challenge, method, path, hash].join("\n");
}

/** Reads a request's proof, leaving its body to be read again. It never throws, so a fault here can't stop anyone. */
export async function checkProof(app: RealApp, request: Request): Promise<Proven> {
  const header = request.headers.get(PROOF_HEADER);
  if (!header) return "missing";
  const without = withoutProof(header);
  if (without) return without.said;
  let sent: { key: string; challenge: string; assertion: Uint8Array };
  try {
    const { key, challenge, assertion } = JSON.parse(atob(header));
    if (typeof key !== "string" || typeof challenge !== "string") return "wrong";
    sent = { key, challenge, assertion: bytes(assertion) };
  } catch {
    return "wrong";
  }
  try {
    const keys = keysOf(app);
    const ids = appIds(app);
    const publicKey = await keys.publicKey(sent.key);
    if (!publicKey) return "unknown";
    const payload = await signedText(sent.challenge, request.method, new URL(request.url).pathname, await request.clone().arrayBuffer());
    try {
      verifyAssertion({ assertion: sent.assertion, payload, publicKey, signCount: 0, ...ids });
    } catch {
      return "wrong";
    }
    // The challenge works once, and that alone stops a copy. Apple also suggests refusing a count that didn't go up, but
    // two requests from one phone can arrive the wrong way round.
    if (!(await keys.spendChallenge(sent.challenge, nowIso()))) return "replayed";
    await keys.keyUsed(sent.key, today());
    return "ok";
  } catch (err) {
    console.error("app proof", err);
    return "error";
  }
}

/**
 * Counts how many requests came from our real app, as `proof_<what>_<answer>`. It refuses nobody. An app starts refusing
 * only once its counts show real people pass. When the app says why it has no proof, that's counted too, as
 * `proof_why_<answer>_<reason>` for all routes together. Only what worked is counted, so a script's failed tries don't drown them out.
 */
export const proven =
  <C extends { request: Request }>(what: string, appOf: (c: C) => RealApp, handler: (c: C) => Promise<Response>) =>
  async (c: C): Promise<Response> => {
    const app = appOf(c);
    const answer = await checkProof(app, c.request);
    const response = await handler(c);
    if (response.ok) {
      later(app.exec, addOne(app.db, `proof_${what}_${answer}`));
      const without = withoutProof(c.request.headers.get(PROOF_HEADER));
      if (without?.why) later(app.exec, addOne(app.db, `proof_why_${without.said}_${without.why}`));
    }
    if (answer === "unknown") response.headers.set(PROOF_HEADER, "unknown");
    return response;
  };
