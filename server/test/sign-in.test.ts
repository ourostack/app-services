import { env as bindings } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyStore } from "../attest.ts";
import { newSecret } from "../contact.ts";
import { sha256Hex } from "../http.ts";
import { LIMITS } from "../limits.ts";
import { accountFor, alreadyHasAccount, clearExpired, identityRows, keepProof, prove, sendSignIn, signUpProof, type Proof, type SignIn } from "../sign-in.ts";

const db = (bindings as unknown as { DB: D1Database }).DB;
const exec = createExecutionContext();
let mail: { to: string; text: string }[] = [];
let ip = 0;
const from = (address = `203.0.113.${ip++ % 250}`) => new Request("https://api.example", { headers: { "cf-connecting-ip": address } });
const app: SignIn = { app: "Example", db, exec, secret: "s", email: { linkHost: "app.example", send: async (to, { text }) => void mail.push({ to, text }) } };
const apple = (subject: string, email: string | null = null, refresh_token: string | null = null): Proof => ({ kind: "apple", subject, email, refresh_token });

async function ask(to: unknown, s = app, request = from(), linkOnly = false) {
  const verifier = newSecret();
  await sendSignIn(s, request, to, await sha256Hex(verifier), linkOnly);
  const text = mail.at(-1)?.text ?? "";
  return { verifier, text, code: /\d{6}/.exec(text)?.[0], link: /signin#(\S+)/.exec(text)?.[1] };
}

async function makeAccount(proof: Proof, id: string = crypto.randomUUID()) {
  await db.batch([db.prepare("INSERT INTO accounts (id, name, created_at) VALUES (?1, 'Sam', '2026')").bind(id), ...identityRows(db, proof, id)]);
  return id;
}

beforeEach(async () => {
  mail = [];
  await db.batch(["rate_limits", "proofs", "accounts"].map((table) => db.prepare(`DELETE FROM ${table}`)));
});

describe("a code or link", () => {
  it("proves the address it went to, once", async () => {
    const { verifier, code } = await ask(" Sam@Example.com ");
    expect(mail[0]?.to).toBe("sam@example.com");
    expect(await prove(app, from(), { code, verifier })).toMatchObject({ kind: "email", subject: "sam@example.com" });
    await expect(prove(app, from(), { code, verifier })).rejects.toMatchObject({ code: "wrong_code" });
    const second = await ask("sam@example.com");
    expect(await prove(app, from(), { link: second.link, verifier: second.verifier })).toMatchObject({ subject: "sam@example.com" });
    await expect(prove(app, from(), { code: second.code, verifier: second.verifier })).rejects.toMatchObject({ code: "wrong_code" });
  });

  it("does nothing on another phone, or after five wrong tries", async () => {
    const { verifier, code, link } = await ask("sam@example.com");
    await expect(prove(app, from(), { code, verifier: newSecret() })).rejects.toMatchObject({ code: "wrong_code" });
    await expect(prove(app, from(), { link, verifier: newSecret() })).rejects.toMatchObject({ code: "proof_expired" });
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i++) await expect(prove(app, from(), { code: wrong, verifier })).rejects.toMatchObject({ code: "wrong_code" });
    await expect(prove(app, from(), { code, verifier })).rejects.toMatchObject({ code: "wrong_code" });
  });

  it("talks about a browser to somebody on a website, and about a phone to everybody else", async () => {
    const both: { text: string; html: string }[] = [];
    const email = { linkHost: "app.example", send: async (_to: string, sent: { text: string; html: string }) => void both.push(sent) };
    const refused = "That link is used up, or";
    for (const [s, words, why] of [
      [{ ...app, email, browser: true }, "open this link in the browser where you asked for it:", `${refused} you asked for it in another browser. Ask for a new one here.`],
      [{ ...app, email }, "tap this link on the phone you're signing in on:", `${refused} it was for another phone. Ask for a new one here.`],
    ] as [SignIn, string, string][]) {
      both.length = 0;
      await ask("sam@example.com", s);
      await ask("sam@example.com", s, from(), true);
      for (const part of [both[0]!.text, both[0]!.html]) expect(part).toContain(`Or ${words}`);
      for (const part of [both[1]!.text, both[1]!.html]) expect(part).toContain(words[0]!.toUpperCase() + words.slice(1));
      if (s.browser) for (const { text, html } of both) expect(text + html).not.toMatch(/phone/i);
      const { link, verifier } = await ask("sam@example.com", { ...s, email: app.email });
      const ranOut = "That sign-in ran out. Ask for a new one.";
      for (const [held, message] of [[undefined, s.browser ? why : ranOut], [null, s.browser ? why : ranOut], ["", why], [newSecret(), why]]) {
        await expect(prove(s, from(), { link, verifier: held })).rejects.toMatchObject({ code: "proof_expired", message });
      }
      expect(await prove(s, from(), { link, verifier })).toMatchObject({ subject: "sam@example.com" });
      await expect(prove(s, from(), { link, verifier })).rejects.toMatchObject({ code: "proof_expired", message: why });
    }
  });

  it("runs out", async () => {
    const { verifier, code } = await ask("sam@example.com");
    await db.prepare("UPDATE proofs SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    await expect(prove(app, from(), { code, verifier })).rejects.toMatchObject({ status: 401 });
  });

  it("stops at each limit, and an email carries only its link once codes run out", async () => {
    const one = (max: number) => ({ max, bucket: crypto.randomUUID(), windowSeconds: 3600 });
    const home = from("203.0.113.251");
    const network = { ...app, limits: { codesPerIp: one(1) } };
    await ask("a@example.com", network, home);
    await expect(ask("b@example.com", network, home)).rejects.toMatchObject({ status: 429 });
    const address = { ...app, limits: { codesPerAddress: one(1) } };
    await ask("sam@example.com", address, home);
    await expect(ask("sam@example.com", address, home)).rejects.toMatchObject({ status: 429 });
    await ask("sam@example.com", address);
    const inbox = { ...app, limits: { emailsPerAddress: one(1) } };
    await ask("sam@example.com", inbox);
    await expect(ask("sam@example.com", inbox)).rejects.toMatchObject({ status: 429 });
    const block = { ...app, limits: { codesPerIpBlock: one(1) } };
    await ask("a@example.com", block, from("2001:db8:1:1::1"));
    await expect(ask("b@example.com", block, from("2001:db8:1:2::1"))).rejects.toMatchObject({ status: 429 });
    const codes = { ...app, limits: { emailedCodesPerDay: one(1) } };
    expect((await ask("c@example.com", codes)).code).toBeDefined();
    const later = await ask("d@example.com", codes);
    expect([later.code, typeof later.link]).toEqual([undefined, "string"]);
  });

  it("costs only so much a day, however many addresses ask", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const texted = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}, { status: 201 }));
    const day = (bucket: string) => ({ bucket, max: 1, windowSeconds: 86_400 });
    const s: SignIn = { ...app, text: { keySid: "SK1", keySecret: "s", serviceSid: "VA1" }, limits: { textsPerDay: day("t"), emailsPerDay: day("e") } };
    await ask("+15552010123", s);
    const sent = texted.mock.calls.length;
    await expect(ask("+15552010124", s)).rejects.toMatchObject({ code: "text_unavailable" });
    expect(texted.mock.calls.length).toBe(sent);
    await ask("a@example.com", s);
    await expect(ask("b@example.com", s)).rejects.toMatchObject({ code: "email_unavailable" });
    expect(mail).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("says why when a way of signing in is off or its message can't go", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = (code: string): SignIn => ({ ...app, email: { linkHost: "app.example", send: async () => { throw Object.assign(new Error(), { code }); } } });
    const refused: [unknown, SignIn, string][] = [
      ["nobody", app, "invalid_contact"],
      ["+15552010123", app, "text_unavailable"],
      ["+442079460123", app, "cannot_text"],
      ["sam@example.com", { ...app, email: undefined }, "email_unavailable"],
      ["sam@example.com", failing("E_RECIPIENT_SUPPRESSED"), "cannot_email"],
      ["sam@example.com", failing("other"), "email_failed"],
    ];
    for (const [to, s, code] of refused) await expect(ask(to, s), code).rejects.toMatchObject({ code });
    await expect(sendSignIn(app, from(), "sam@example.com", "short")).rejects.toMatchObject({ code: "invalid_challenge" });
    await expect(prove(app, from(), { apple: {} })).rejects.toMatchObject({ code: "apple_unavailable" });
    vi.restoreAllMocks();
  });
});

describe("an account", () => {
  it("needs a proof, and an old build without one is told to update", async () => {
    for (const none of [undefined, null]) await expect(signUpProof(app, from(), none)).rejects.toMatchObject({ status: 403, code: "update_app", message: expect.stringContaining("Update Example") });
    for (const bad of ["", "made-up", 7, {}]) await expect(signUpProof(app, from(), bad)).rejects.toMatchObject({ status: 401 });
  });

  it("isn't made from a code that was only sent", async () => {
    const { link } = await ask("sam@example.com");
    await expect(signUpProof(app, from(), link)).rejects.toMatchObject({ status: 401 });
  });

  it("spends its proof, which works until then", async () => {
    const token = await keepProof(db, apple("001", "sam@example.com"));
    await signUpProof(app, from(), token);
    const proof = await signUpProof(app, from(), token);
    const id = await makeAccount(proof);
    await expect(signUpProof(app, from(), token)).rejects.toMatchObject({ code: "proof_expired" });
    expect(await accountFor(db, proof)).toBe(id);
    expect(await accountFor(db, { kind: "email", subject: "sam@example.com", email: null, refresh_token: null })).toBe(id);
  });

  it("is made once when two requests carry one proof", async () => {
    const proof = apple("002");
    await makeAccount(proof);
    const err = await makeAccount(proof).catch((e) => e);
    expect(alreadyHasAccount(err)).toBe(true);
    expect(await db.prepare("SELECT count(*) AS n FROM accounts").first("n")).toBe(1);
  });

  it("opens by an address Apple verified, and by Apple from then on", async () => {
    const id = await makeAccount({ kind: "email", subject: "sam@example.com", email: null, refresh_token: null });
    expect(await accountFor(db, apple("003"))).toBeNull();
    expect(await accountFor(db, apple("003", "sam@example.com", "r1"))).toBe(id);
    expect(await accountFor(db, apple("003", null, "r2"))).toBe(id);
    expect(await db.prepare("SELECT refresh_token FROM identities WHERE kind = 'apple'").first("refresh_token")).toBe("r2");
  });

  it("is limited for each network", async () => {
    const home = from("203.0.113.252");
    for (let i = 0; i < LIMITS.accountsPerIp.max; i++) await expect(signUpProof(app, home, "made-up")).rejects.toMatchObject({ status: 401 });
    await expect(signUpProof(app, home, "made-up")).rejects.toMatchObject({ status: 429 });
  });
});

it("clears only what has run out", async () => {
  const keep = await keepProof(db, apple("004"));
  await keepProof(db, apple("005"));
  await db.prepare("UPDATE proofs SET expires_at = '2020-01-01T00:00:00.000Z' WHERE subject = '005'").run();
  expect(clearExpired({ ...app, keys: {} as KeyStore })).toHaveLength(2);
  await db.batch(clearExpired(app));
  expect((await signUpProof(app, from(), keep)).subject).toBe("004");
  expect(await db.prepare("SELECT count(*) AS n FROM proofs").first("n")).toBe(1);
});
