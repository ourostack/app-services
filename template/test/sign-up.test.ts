import { applyD1Migrations, createExecutionContext, waitOnExecutionContext, type D1Migration } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { LIMITS, newSecret, sha256Hex } from "app-services";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

const { TEST_MIGRATIONS, ...rest } = bindings as unknown as Env & { TEST_MIGRATIONS: D1Migration[] };
const mail: string[] = [];
const env: Env = { ...rest, SIGN_IN_SECRET: "a test secret", LINK_HOST: "api.example.com", EMAIL_FROM: "hello@example.com", EMAIL: { send: async ({ text }: { text: string }) => void mail.push(text) } as unknown as SendEmail };
const db = env.DB;

let phones = 0;
interface Sent { method?: string; body?: unknown; token?: string; ip?: string; appProof?: string; env?: Env }

async function call(path: string, { method = "POST", body, token, ip = `198.51.100.${phones++ % 250}`, appProof, env: e = env }: Sent = {}) {
  const headers = new Headers({ "cf-connecting-ip": ip });
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (appProof) headers.set("x-app-proof", appProof);
  const exec = createExecutionContext();
  const answer = await worker.fetch(new Request(`https://api.example.com${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), e, exec);
  await waitOnExecutionContext(exec);
  return { status: answer.status, body: (await answer.json()) as any };
}

const people = () => db.prepare("SELECT count(*) AS n FROM accounts").first<number>("n");

/** Asks for a code, reads it in the email, and signs in with it. */
async function signIn(to: string) {
  const verifier = newSecret();
  expect((await call("/v1/signin/code", { body: { to, challenge: await sha256Hex(verifier) } })).status).toBe(202);
  return (await call("/v1/signin", { body: { code: /\d{6}/.exec(mail.at(-1)!)![0], verifier } })).body as { proof?: string; token?: string };
}

beforeEach(async () => {
  await applyD1Migrations(db, TEST_MIGRATIONS);
  await db.batch(["accounts", "proofs", "rate_limits", "event_counts"].map((table) => db.prepare(`DELETE FROM ${table}`)));
});

describe("signing up", () => {
  it("makes an account from a proved email, and opens it again", async () => {
    const { proof } = await signIn("sam@example.com");
    const made = await call("/v1/accounts", { body: { name: "Sam", proof } });
    expect(made.status).toBe(201);
    expect((await call("/v1/me", { method: "GET", token: made.body.token })).body.name).toBe("Sam");
    const { token } = await signIn("sam@example.com");
    expect((await call("/v1/me", { method: "DELETE", token })).status).toBe(200);
    expect((await call("/v1/me", { method: "GET", token: made.body.token })).status).toBe(401);
    expect(await people()).toBe(0);
  });

  it("makes an account from a Google sign-in, and opens it again by Google or email", async () => {
    const url64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const json64 = (value: object) => url64(new TextEncoder().encode(JSON.stringify(value)));
    const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
    const google = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", google.publicKey)) as JsonWebKey;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ keys: [{ ...jwk, kid: "g1" }] }));
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://accounts.google.com", aud: "web.example", sub: "110", iat: now, exp: now + 3600, nonce: await sha256Hex("raw"), email: "sam@gmail.com", email_verified: true };
    const unsigned = `${json64({ alg: "RS256", kid: "g1" })}.${json64(claims)}`;
    const idToken = `${unsigned}.${url64(new Uint8Array(await crypto.subtle.sign(rsa.name, google.privateKey, new TextEncoder().encode(unsigned))))}`;
    const withGoogle = () => call("/v1/signin", { env: { ...env, GOOGLE_CLIENT_ID: "web.example" }, body: { google: { idToken, nonce: "raw" } } });

    const made = await call("/v1/accounts", { body: { name: "Sam", proof: (await withGoogle()).body.proof } });
    expect(made.status).toBe(201);
    const again = await withGoogle();
    vi.restoreAllMocks();
    for (const { token } of [again.body, await signIn("sam@gmail.com")]) expect((await call("/v1/me", { method: "GET", token })).body.name).toBe("Sam");
    expect(await people()).toBe(1);
  });

  it("makes no account without a proof", async () => {
    for (const proof of ["", "made-up", 7]) expect((await call("/v1/accounts", { body: { name: "Sam", proof } })).status).toBe(401);
    const { proof } = await signIn("sam@example.com");
    expect((await call("/v1/accounts", { body: { name: "Sam", proof } })).status).toBe(201);
    expect((await call("/v1/accounts", { body: { name: "Sam again", proof } })).status).toBe(401);
    expect(await people()).toBe(1);
  });

  it("tells a build with no proof to update", async () => {
    const answer = await call("/v1/accounts", { body: { name: "Sam" } });
    expect([answer.status, answer.body.error.code]).toEqual([403, "update_app"]);
    expect(answer.body.error.message).toMatch(/^Update /);
    expect(await people()).toBe(0);
  });

  it("limits accounts and codes from one network", async () => {
    const ip = "203.0.113.7";
    const signUps = [];
    for (let i = 0; i <= LIMITS.accountsPerIp.max; i++) signUps.push((await call("/v1/accounts", { ip, body: { name: "Sam", proof: "made-up" } })).status);
    expect(signUps.at(-2)).toBe(401);
    expect(signUps.at(-1)).toBe(429);
    const codes = [];
    for (let i = 0; i <= LIMITS.codesPerIp.max; i++) codes.push((await call("/v1/signin/code", { ip, body: { to: `sam${i}@example.com`, challenge: "a".repeat(64) } })).status);
    expect(codes.at(-2)).toBe(202);
    expect(codes.at(-1)).toBe(429);
  });

  it("still signs somebody in by link when a stranger has used up their codes", async () => {
    const { proof } = await signIn("sam@example.com");
    await call("/v1/accounts", { body: { name: "Sam", proof } });
    await db.prepare("UPDATE rate_limits SET count = 1000 WHERE key LIKE 'code-day:%' OR key LIKE 'code-to-day:%'").run();
    const verifier = newSecret();
    expect((await call("/v1/signin/code", { body: { to: "sam@example.com", challenge: await sha256Hex(verifier) } })).status).toBe(202);
    const link = /https:\/\/api\.example\.com\/signin#(\S+)/.exec(mail.at(-1)!)![1];
    expect((await call("/v1/signin", { body: { link, verifier } })).body.token).toBeDefined();
  });

  it("stops texts and emails at their daily limits", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const texted = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}, { status: 201 }));
    const withTexts = { ...env, TWILIO_KEY_SID: "SK1", TWILIO_KEY_SECRET: "s", TWILIO_VERIFY_SERVICE: "VA1" };
    const ask = (to: string) => call("/v1/signin/code", { env: withTexts, body: { to, challenge: "a".repeat(64) } });
    expect([(await ask("+15552010123")).status, (await ask("a@example.com")).status]).toEqual([202, 202]);
    await db.prepare("UPDATE rate_limits SET count = 100000 WHERE key LIKE 'text-day:%' OR key LIKE 'email-day:%'").run();
    const before = [texted.mock.calls.length, mail.length];
    expect([(await ask("+15552010124")).body.error.code, (await ask("b@example.com")).body.error.code]).toEqual(["text_unavailable", "email_unavailable"]);
    expect([texted.mock.calls.length, mail.length]).toEqual(before);
    vi.restoreAllMocks();
  });

  it("lets a phone without App Attest in, and counts it", async () => {
    for (const [i, appProof] of [undefined, "unsupported", "unavailable", "failed", "late", "nonsense"].entries()) {
      const { proof } = await signIn(`sam${i}@example.com`);
      expect((await call("/v1/accounts", { appProof, body: { name: "Sam", proof } })).status).toBe(201);
    }
    const { results } = await db.prepare("SELECT name, count FROM event_counts WHERE name LIKE 'proof_account_%'").all<{ name: string; count: number }>();
    expect(Object.fromEntries(results.map(({ name, count }) => [name, count]))).toEqual({
      proof_account_missing: 1, proof_account_unsupported: 1, proof_account_unavailable: 1, proof_account_failed: 1, proof_account_late: 1, proof_account_wrong: 1,
    });
  });
});
