import { applyD1Migrations, createExecutionContext, waitOnExecutionContext, type D1Migration } from "cloudflare:test";
import { env as bindings } from "cloudflare:workers";
import { testPhone } from "app-services/testing";
import { expect, it } from "vitest";
import worker, { type Env } from "../src/index";

const { TEST_MIGRATIONS, ...rest } = bindings as unknown as Env & { TEST_MIGRATIONS: D1Migration[] };
const env: Env = { ...rest, SIGN_IN_SECRET: "a test secret", EMAIL_FROM: "hello@example.com", EMAIL: { send: async () => {} } as unknown as SendEmail };

it("knows our app from a copy", async () => {
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  const post = async (path: string, body: object, proof = "") => {
    const exec = createExecutionContext();
    const answer = await worker.fetch(new Request(`https://api.example.com${path}`, { method: "POST", headers: { "x-app-proof": proof }, body: JSON.stringify(body) }), env, exec);
    await waitOnExecutionContext(exec);
    return (await answer.json()) as { challenge: string };
  };
  const body = { to: "sam@example.com", challenge: "a".repeat(64) };
  const ours = await testPhone(env.DB, env.APP_ATTEST_ID!);
  const copy = await testPhone(env.DB, "TEAM123456.com.example.copy");
  const proof = await ours.sign("/v1/signin/code", body, (await post("/v1/app/challenge", {})).challenge);
  await post("/v1/signin/code", body, proof);
  await post("/v1/signin/code", body, proof);
  await post("/v1/signin/code", body, await copy.sign("/v1/signin/code", body, (await post("/v1/app/challenge", {})).challenge));
  const { results } = await env.DB.prepare("SELECT name, count FROM event_counts WHERE name LIKE 'proof_%'").all<{ name: string; count: number }>();
  expect(Object.fromEntries(results.map(({ name, count }) => [name, count]))).toEqual({ proof_code_ok: 1, proof_code_replayed: 1, proof_code_wrong: 1 });
});
