import { env as bindings } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { d1Keys, postChallenge, postKey, proven, type KeyStore, type RealApp } from "../attest.ts";
import { ApiError, base64url, errorResponse, json } from "../http.ts";
import { testPhone } from "../testing.ts";
import real from "./real-attestation.json";

const APP = "TEAM123456.com.example.app";
const db = (bindings as unknown as { DB: D1Database }).DB;
type Settings = Omit<RealApp, "db" | "exec">;
const ours: Settings = { appId: APP };
type Route = (app: RealApp, request: Request) => Promise<Response>;
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function counts(): Promise<Record<string, number>> {
  const { results } = await db.prepare("SELECT name, count FROM event_counts WHERE name LIKE 'proof_%'").all<{ name: string; count: number }>();
  return Object.fromEntries(results.map(({ name, count }) => [name, count]));
}

const answering = (status: number): Route => (app, request) => proven("account", (c: { app: RealApp; request: Request }) => c.app, async () => json({}, status))({ app, request });
const signUpRoute = answering(201);
const failing = answering(401);

async function call(route: Route, path: string, { body, app = ours, proof }: { body?: unknown; app?: Settings; proof?: string } = {}) {
  const exec = createExecutionContext();
  const request = new Request(`https://api.example${path}`, { method: "POST", body: JSON.stringify(body), headers: proof === undefined ? {} : { "x-app-proof": proof } });
  const answer = await route({ db, exec, ...app }, request).catch((err) => errorResponse(err as ApiError));
  await waitOnExecutionContext(exec);
  return { status: answer.status, headers: answer.headers, body: (await answer.json()) as any };
}

const challenge = async () => (await call(postChallenge, "/v1/app/challenge")).body.challenge as string;

const phone = (appId = APP) => testPhone(db, appId);

const signUp = (proof?: string, body: unknown = { name: "Sam" }, app = ours) => call(signUpRoute, "/v1/accounts", { body, proof, app });

beforeEach(async () => void (await db.prepare("DELETE FROM event_counts").run()));

describe("a phone's key", () => {
  const theirs: Settings = { appId: `${real.teamIdentifier}.${real.bundleIdentifier}` };
  const offered = { key: real.keyId, challenge: real.challenge, attestation: real.attestation };
  const give = (value: string) => db.prepare("INSERT OR REPLACE INTO app_challenges (challenge, expires_at) VALUES (?1, '2999-01-01T00:00:00.000Z')").bind(value).run();
  const send = (body: object, app = theirs) => call(postKey, "/v1/app/keys", { body, app });
  const kept = () => db.prepare("SELECT 1 FROM app_keys WHERE key_id = ?1").bind(real.keyId).first();

  it("is kept when Apple signed for it, and its challenge works once", async () => {
    await give(real.challenge);
    expect((await send(offered)).status).toBe(201);
    expect(await kept()).not.toBeNull();
    expect((await send(offered)).body.error.code).toBe("invalid_attestation");
  });

  it("is counted, taken or refused", async () => {
    await give(real.challenge);
    await send(offered);
    await send(offered);
    expect(await counts()).toEqual({ proof_key_ok: 1, proof_key_wrong: 1 });
  });

  it("is refused for another app, another challenge, another key or a changed certificate", async () => {
    await db.prepare("DELETE FROM app_keys").run();
    const changed = Uint8Array.from(atob(real.attestation), (c) => c.charCodeAt(0));
    changed[400] ^= 1;
    const other = base64url(crypto.getRandomValues(new Uint8Array(32)));
    for (const [body, app] of [
      [offered, ours],
      [{ ...offered, challenge: other }, theirs],
      [{ ...offered, key: base64(new Uint8Array(32)) }, theirs],
      [{ ...offered, attestation: base64(changed) }, theirs],
      [{ ...offered, attestation: "not base64!" }, theirs],
    ] as const) {
      await give(body.challenge);
      const answer = await send(body, app);
      expect([answer.status, answer.body.error.code]).toEqual([400, "invalid_attestation"]);
    }
    expect(await kept()).toBeNull();
  });
});

describe("a request's proof", () => {
  const sam = { name: "Sam" };

  it("passes from our app, and not a second time", async () => {
    const proof = await (await phone()).sign("/v1/accounts", sam, await challenge());
    for (const time of [1, 2]) expect((await signUp(proof)).status, String(time)).toBe(201);
    expect(await counts()).toEqual({ proof_account_ok: 1, proof_account_replayed: 1 });
  });

  it("is a replay when the challenge never came from us", async () => {
    await signUp(await (await phone()).sign("/v1/accounts", sam, "made-up"));
    expect(await counts()).toEqual({ proof_account_replayed: 1 });
  });

  it("passes when two from one phone arrive the wrong way round", async () => {
    const mine = await phone();
    const proofs = [await mine.sign("/v1/accounts", sam, await challenge()), await mine.sign("/v1/accounts", sam, await challenge())];
    for (const proof of proofs.reverse()) await signUp(proof);
    expect(await counts()).toEqual({ proof_account_ok: 2 });
  });

  it("is wrong for other words, another route, another app, or nonsense", async () => {
    const mine = await phone();
    await signUp(await mine.sign("/v1/accounts", { name: "Someone else" }, await challenge()));
    await signUp(await mine.sign("/v1/signin", sam, await challenge()));
    await signUp(await (await phone("TEAM123456.com.example.other")).sign("/v1/accounts", sam, await challenge()));
    await signUp("nonsense");
    await signUp(btoa("{}"));
    expect(await counts()).toEqual({ proof_account_wrong: 5 });
  });

  it("stops nobody who has none, and says which it was", async () => {
    for (const proof of [undefined, "unsupported", "unavailable", "failed", "late"]) expect((await signUp(proof)).status).toBe(201);
    expect(await counts()).toEqual({ proof_account_missing: 1, proof_account_unsupported: 1, proof_account_unavailable: 1, proof_account_failed: 1, proof_account_late: 1 });
  });

  it("says why there's none, and never in the app's own words", async () => {
    for (const proof of ["failed attest_invalid_key", "late attest", "unavailable keep_unreachable", "failed sam@example.com"]) expect((await signUp(proof)).status).toBe(201);
    expect(await counts()).toEqual({
      proof_account_failed: 2, proof_account_late: 1, proof_account_unavailable: 1,
      proof_why_failed_attest_invalid_key: 1, proof_why_late_attest: 1, proof_why_unavailable_keep_unreachable: 1, proof_why_failed_other: 1,
    });
  });

  it("stops nobody when checking breaks", async () => {
    const proof = await (await phone()).sign("/v1/accounts", sam, await challenge());
    expect((await signUp(proof, sam, {})).status).toBe(201);
    expect(await counts()).toEqual({ proof_account_error: 1 });
  });

  it("tells the app when we don't have its key, so it makes another", async () => {
    const mine = await phone();
    await db.prepare("DELETE FROM app_keys WHERE key_id = ?1").bind(mine.key).run();
    const answer = await signUp(await mine.sign("/v1/accounts", sam, await challenge()));
    expect([answer.status, answer.headers.get("x-app-proof")]).toEqual([201, "unknown"]);
  });

  it("isn't counted when the request fails", async () => {
    await call(failing, "/v1/accounts", { body: sam });
    expect(await counts()).toEqual({});
  });
});

it("an app can keep its keys elsewhere, and change the limits", async () => {
  const challenges = new Set<string>();
  const known = new Map<string, string>();
  const keys: KeyStore = {
    addChallenge: async (value) => challenges.add(value),
    spendChallenge: async (value) => challenges.delete(value),
    addKey: async (id, publicKey) => known.set(id, publicKey),
    publicKey: async (id) => known.get(id) ?? null,
    keyUsed: async () => {},
  };
  const app: Settings = { ...ours, keys, limits: { challengesPerIp: { bucket: "few", max: 1, windowSeconds: 3600 } } };
  const given = (await call(postChallenge, "/challenge", { app })).body.challenge as string;
  expect((await call(postChallenge, "/challenge", { app })).status).toBe(429);
  const mine = await testPhone(db, APP, keys);
  await signUp(await mine.sign("/v1/accounts", { name: "Sam" }, given), { name: "Sam" }, app);
  expect(await counts()).toEqual({ proof_account_ok: 1 });
  expect(await d1Keys(db).publicKey(mine.key)).toBeNull();
});
