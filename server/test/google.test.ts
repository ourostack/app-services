import { env as bindings } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { verifyGoogleIdentity } from "../google.ts";
import { sha256Hex } from "../http.ts";
import { accountFor, identityRows, prove, type Proof, type SignIn } from "../sign-in.ts";

const db = (bindings as unknown as { DB: D1Database }).DB;
const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
const url64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const json64 = (value: object) => url64(new TextEncoder().encode(JSON.stringify(value)));

let google: CryptoKeyPair;
let stranger: CryptoKeyPair;
let keys: object[];

beforeAll(async () => {
  google = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair;
  stranger = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair;
  keys = [{ ...((await crypto.subtle.exportKey("jwk", google.publicKey)) as JsonWebKey), kid: "g1" }];
});
beforeEach(() => db.batch(["rate_limits", "proofs", "accounts"].map((table) => db.prepare(`DELETE FROM ${table}`))));
afterEach(() => vi.restoreAllMocks());

async function token(claims: object = {}, signer = google): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: "https://accounts.google.com", aud: "web.example", sub: "110", iat: now, exp: now + 3600, nonce: await sha256Hex("raw"), email: "Sam@gmail.com", email_verified: true, ...claims };
  const unsigned = `${json64({ alg: "RS256", kid: "g1", typ: "JWT" })}.${json64(body)}`;
  return `${unsigned}.${url64(new Uint8Array(await crypto.subtle.sign(rsa.name, signer.privateKey, new TextEncoder().encode(unsigned))))}`;
}

const keyServer = (status = 200) => vi.fn<typeof fetch>(async () => Response.json({ keys }, { status }));
const verify = (identityToken: string, fetcher: typeof fetch = keyServer()) => verifyGoogleIdentity({ identityToken, rawNonce: "raw" }, { clientIds: ["web.example"], fetcher });

it("gives who Google vouches for, by either name Google goes by", async () => {
  const server = keyServer();
  expect(await verify(await token(), server)).toEqual({ sub: "110", email: "Sam@gmail.com" });
  expect(server.mock.calls[0]?.[0]).toBe("https://www.googleapis.com/oauth2/v3/certs");
  expect((await verify(await token({ iss: "accounts.google.com" }))).sub).toBe("110");
});

it("gives only an address that's theirs today", async () => {
  expect((await verify(await token({ email: "sam@work.example", hd: "work.example" }))).email).toBe("sam@work.example");
  expect((await verify(await token({ email: "sam@example.com" }))).email).toBeNull();
  expect((await verify(await token({ email: "sam@notgmail.com" }))).email).toBeNull();
  expect((await verify(await token({ email_verified: false }))).email).toBeNull();
  expect((await verify(await token({ email: "sam@work.example", hd: "work.example", email_verified: false }))).email).toBeNull();
  expect((await verify(await token({ email: undefined }))).email).toBeNull();
});

it("refuses a token that isn't Google's, or isn't for this app and sign-in", async () => {
  const refused: [object, string][] = [
    [{ iss: "https://appleid.apple.com" }, "invalid_issuer"],
    [{ aud: "android.example" }, "invalid_audience"],
    [{ exp: 1 }, "expired_identity_token"],
    [{ nonce: "raw" }, "invalid_nonce"],
  ];
  for (const [claims, code] of refused) await expect(verify(await token(claims)), code).rejects.toMatchObject({ code, message: expect.stringContaining("Google") });
  await expect(verify(await token({}, stranger))).rejects.toMatchObject({ code: "invalid_identity_token" });
  await expect(verify(await token(), keyServer(500))).rejects.toMatchObject({ code: "google_unavailable", status: 502 });
});

const app: SignIn = { app: "Example", db, exec: createExecutionContext(), google: { clientIds: ["web.example"] } };
const request = () => new Request("https://api.example", { headers: { "cf-connecting-ip": "203.0.113.7" } });
const makeAccount = async (proof: Proof, id: string) => {
  await db.batch([db.prepare("INSERT INTO accounts (id, name, created_at) VALUES (?1, 'Sam', '2026')").bind(id), ...identityRows(db, proof, id)]);
  return id;
};

it("proves somebody, whose Gmail address then finds the same account", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(keyServer());
  const proof = await prove(app, request(), { google: { idToken: await token(), nonce: "raw" } });
  expect(proof).toEqual({ kind: "google", subject: "110", email: "sam@gmail.com", refresh_token: null });
  const id = await makeAccount(proof, "a1");
  expect(await accountFor(db, proof)).toBe(id);
  expect(await accountFor(db, { kind: "email", subject: "sam@gmail.com", email: null, refresh_token: null })).toBe(id);
  // The same number from Apple is somebody else.
  expect(await accountFor(db, { kind: "apple", subject: "110", email: null, refresh_token: null })).toBeNull();
});

it("opens the account that already has the address, and only when Google answers for it", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(keyServer());
  const id = await makeAccount({ kind: "email", subject: "sam@example.com", email: null, refresh_token: null }, "a2");
  const once = await prove(app, request(), { google: { idToken: await token({ email: "sam@example.com" }), nonce: "raw" } });
  expect(await accountFor(db, once)).toBeNull();
  const theirs = await prove(app, request(), { google: { idToken: await token({ email: "sam@example.com", hd: "example.com" }), nonce: "raw" } });
  expect(await accountFor(db, theirs)).toBe(id);
});

it("is off without a client ID, and takes nothing extra", async () => {
  await expect(prove({ ...app, google: null }, request(), { google: {} })).rejects.toMatchObject({ code: "google_unavailable", status: 503 });
  await expect(prove(app, request(), { google: { idToken: "x", nonce: "raw", email: "sam@gmail.com" } })).rejects.toMatchObject({ code: "unexpected_field" });
});
