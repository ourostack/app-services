import {
  ApiError, accountFor, alreadyHasAccount, clearExpired, errorResponse, identityRows, json, keepProof, later, newSecret, nowIso,
  onlyKeys, postChallenge, postKey, prove, proven, readJson, revokeAppleToken, sendSignIn, sha256Hex, signUpProof, type SignIn,
} from "app-services";

/** A setting that's missing turns that way of signing in off. README.md says where each comes from. */
export interface Env {
  DB: D1Database;
  /** A secret: any long random text. */
  SIGN_IN_SECRET?: string;
  EMAIL?: SendEmail;
  EMAIL_FROM?: string;
  /** Where emailed links go: this Worker's own domain, or a site that answers `/signin`. Email is off without it. */
  LINK_HOST?: string;
  /** The app's team and bundle ID, such as TEAM123456.com.example.app. */
  APP_ATTEST_ID?: string;
  /** The key that ends Sign in with Apple when an account is deleted. The second is a secret. */
  APPLE_KEY_ID?: string;
  APPLE_KEY_P8?: string;
  /** The web client ID an Android app signs in to Google with. */
  GOOGLE_CLIENT_ID?: string;
  /** Texting, through Twilio Verify. The first two are secrets. */
  TWILIO_KEY_SID?: string;
  TWILIO_KEY_SECRET?: string;
  TWILIO_VERIFY_SERVICE?: string;
}

interface Ctx {
  request: Request;
  env: Env;
  exec: Pick<ExecutionContext, "waitUntil">;
}

const APP = "Example";

function signIn({ env, exec }: Ctx): SignIn {
  const [teamId = "", ...bundle] = (env.APP_ATTEST_ID ?? "").split(".");
  const clientId = bundle.join(".");
  const { TWILIO_KEY_SID: keySid, TWILIO_KEY_SECRET: keySecret, TWILIO_VERIFY_SERVICE: serviceSid } = env;
  return {
    app: APP,
    db: env.DB,
    exec,
    secret: env.SIGN_IN_SECRET,
    appId: env.APP_ATTEST_ID,
    email: env.EMAIL && env.EMAIL_FROM && env.LINK_HOST ? { linkHost: env.LINK_HOST, send: (to, mail) => env.EMAIL!.send({ from: { email: env.EMAIL_FROM!, name: APP }, to, ...mail }) } : null,
    text: keySid && keySecret && serviceSid ? { keySid, keySecret, serviceSid } : null,
    apple: clientId ? { clientIds: [clientId], key: env.APPLE_KEY_ID && env.APPLE_KEY_P8 ? { teamId, clientId, keyId: env.APPLE_KEY_ID, privateKey: env.APPLE_KEY_P8 } : null } : undefined,
    google: env.GOOGLE_CLIENT_ID ? { clientIds: [env.GOOGLE_CLIENT_ID] } : null,
  };
}

async function newSession(db: D1Database, accountId: string): Promise<{ token: string; row: D1PreparedStatement }> {
  const token = newSecret();
  return { token, row: db.prepare("INSERT INTO sessions (token_hash, account_id, created_at) VALUES (?1, ?2, ?3)").bind(await sha256Hex(token), accountId, nowIso()) };
}

/** Sends a code to `to`, an email address or phone number. */
async function postCode(c: Ctx): Promise<Response> {
  const body = await readJson(c.request);
  onlyKeys(body, ["to", "challenge"]);
  await sendSignIn(signIn(c), c.request, body.to, body.challenge);
  return json({ ok: true }, 202);
}

/** `{token}` for somebody we know, and `{proof}` for somebody new, to make their account with. */
async function postSignIn(c: Ctx): Promise<Response> {
  const proof = await prove(signIn(c), c.request, await readJson(c.request));
  const account = await accountFor(c.env.DB, proof);
  if (!account) return json({ proof: await keepProof(c.env.DB, proof) });
  const { token, row } = await newSession(c.env.DB, account);
  await row.run();
  return json({ token });
}

async function postAccount(c: Ctx): Promise<Response> {
  const body = await readJson(c.request);
  const proof = await signUpProof(signIn(c), c.request, body.proof);
  onlyKeys(body, ["proof", "name"]);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 60) throw new ApiError(400, "invalid_name", "A name has 1 to 60 characters.");
  const id = crypto.randomUUID();
  const { token, row } = await newSession(c.env.DB, id);
  try {
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO accounts (id, name, created_at) VALUES (?1, ?2, ?3)").bind(id, name, nowIso()),
      ...identityRows(c.env.DB, proof, id),
      row,
    ]);
  } catch (err) {
    if (alreadyHasAccount(err)) throw new ApiError(409, "identity_taken", "You already have an account. Sign in again to open it.");
    throw err;
  }
  return json({ id, name, token }, 201);
}

async function whoever(c: Ctx): Promise<{ id: string; name: string }> {
  const token = /^Bearer (.+)$/.exec(c.request.headers.get("authorization") ?? "")?.[1];
  const found = token && (await c.env.DB.prepare("SELECT a.id, a.name FROM accounts a JOIN sessions s ON s.account_id = a.id WHERE s.token_hash = ?1").bind(await sha256Hex(token)).first<{ id: string; name: string }>());
  if (!found) throw new ApiError(401, "signed_out", "Sign in first.");
  return found;
}

/** Deletes the account, and tells Apple, which asks that of every app that signs people in with it. */
async function deleteMe(c: Ctx): Promise<Response> {
  const { id } = await whoever(c);
  const key = signIn(c).apple?.key;
  const { results } = await c.env.DB.prepare("SELECT refresh_token FROM identities WHERE account_id = ?1 AND refresh_token IS NOT NULL").bind(id).all<{ refresh_token: string }>();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM proofs WHERE subject IN (SELECT subject FROM identities WHERE account_id = ?1)").bind(id),
    c.env.DB.prepare("DELETE FROM accounts WHERE id = ?1").bind(id),
  ]);
  if (key) for (const { refresh_token } of results) later(c.exec, revokeAppleToken(refresh_token, key));
  return json({ ok: true });
}

/** Where an emailed link lands when it's opened somewhere without the app. In the app's phone, the app opens instead. */
async function linkPage(): Promise<Response> {
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign in to ${APP}</title><body style="font:18px/1.5 system-ui,sans-serif;margin:3rem auto;max-width:30rem;padding:0 1rem"><h1>Open this on your phone</h1><p>This link signs you in to ${APP}. Open it on the phone you asked from.</p></body></html>`;
  return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" } });
}

/** Tells iPhones that the app opens `/signin`. The app needs `applinks:` and this domain in its Associated Domains. */
async function appLinks({ env }: Ctx): Promise<Response> {
  const appIDs = env.APP_ATTEST_ID ? [env.APP_ATTEST_ID] : [];
  return json({ applinks: { details: [{ appIDs, components: [{ "/": "/signin" }] }] } });
}

const routes: Record<string, (c: Ctx) => Promise<Response>> = {
  "POST /v1/app/challenge": (c) => postChallenge(signIn(c), c.request),
  "POST /v1/app/keys": (c) => postKey(signIn(c), c.request),
  "POST /v1/signin/code": proven("code", signIn, postCode),
  "POST /v1/signin": proven("signin", signIn, postSignIn),
  "POST /v1/accounts": proven("account", signIn, postAccount),
  "GET /v1/me": async (c) => json(await whoever(c)),
  "DELETE /v1/me": deleteMe,
  "GET /signin": linkPage,
  "GET /.well-known/apple-app-site-association": appLinks,
};

export default {
  async fetch(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    try {
      const route = routes[`${request.method} ${new URL(request.url).pathname}`];
      if (!route) throw new ApiError(404, "not_found", "There's nothing here.");
      return await route({ request, env, exec });
    } catch (err) {
      if (err instanceof ApiError) return errorResponse(err);
      console.error("unhandled", err);
      return errorResponse(new ApiError(500, "internal", "Something went wrong on our side. Try again."));
    }
  },

  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await env.DB.batch(clearExpired({ db: env.DB }));
  },
};
