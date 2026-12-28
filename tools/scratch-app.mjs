#!/usr/bin/env node
// Starts a new app from template/, the way anybody would, and shows sign-up is protected before a line of it is changed.
//
//   node tools/scratch-app.mjs <package.tgz> <check.mjs>
//
// It runs the app's own tests and our sign-up check, then the app itself, and asks it for an account with no proof.
// Then it takes the protection's test away, and the check has to fail.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const [tarball, check] = process.argv.slice(2).map((path) => resolve(path));
const root = join(import.meta.dirname, "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const wants = JSON.parse(readFileSync(join(root, "template/package.json"), "utf8")).dependencies["app-services"];
expect("the template installs this version", wants, `https://github.com/ourostack/app-services/releases/download/v${version}/app-services-${version}.tgz`);

const app = mkdtempSync(join(tmpdir(), "scratch-app-"));
let server;
try {
  cpSync(join(root, "template"), app, { recursive: true, filter: (path) => !/node_modules|\.wrangler/.test(path) });
  const run = (command, ...args) => execFileSync(command, args, { cwd: app, stdio: "inherit" });
  run("npm", "install", "--no-audit", "--no-fund", tarball);
  run("npm", "run", "typecheck");
  run("npm", "test");
  run("git", "init", "-q");
  run("git", "add", ".");
  run("node", check, ".");

  renameSync(join(app, ".dev.vars.example"), join(app, ".dev.vars"));
  run("npx", "wrangler", "d1", "migrations", "apply", "DB", "--local");
  server = spawn("npx", ["wrangler", "dev", "--port", "8799"], { cwd: app, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => (log += chunk));
  const url = "http://127.0.0.1:8799";
  const post = async (path, body) => {
    const answer = await fetch(url + path, { method: "POST", body: JSON.stringify(body) });
    return { status: answer.status, body: await answer.json() };
  };
  await until("the app to start", () => fetch(url).then(() => true, () => false), () => log);

  const none = await post("/v1/accounts", { name: "Sam" });
  console.log("An account with no proof:", none.status, JSON.stringify(none.body));
  expect("no proof", none.status, 403);
  const madeUp = await post("/v1/accounts", { name: "Sam", proof: "made-up" });
  console.log("An account with a made-up proof:", madeUp.status, JSON.stringify(madeUp.body));
  expect("a made-up proof", madeUp.status, 401);

  const verifier = "scratch-app-verifier";
  const challenge = createHash("sha256").update(verifier).digest("hex");
  expect("asking for a code", (await post("/v1/signin/code", { to: "sam@example.com", challenge })).status, 202);
  // `wrangler dev` writes the email to a file, and says where.
  const mail = await until("the email", () => /(\/\S+email\S*\.(?:txt|text))/.exec(log)?.[1], () => log);
  const code = /\d{6}/.exec(readFileSync(mail, "utf8"))[0];
  const { proof } = (await post("/v1/signin", { code, verifier })).body;
  const made = await post("/v1/accounts", { name: "Sam", proof });
  console.log("An account with a proved email:", made.status);
  expect("a proved email", made.status, 201);

  const tests = join(app, "test/sign-up.test.ts");
  writeFileSync(tests, readFileSync(tests, "utf8").replace('it("makes no account without a proof"', 'it("makes an account"'));
  const without = spawnSync("node", [check, "."], { cwd: app, encoding: "utf8" });
  console.log("The check, with that protection's test gone:", without.status, (without.stdout + without.stderr).trim());
  expect("the check without a protection", without.status, 1);
} finally {
  if (server && server.exitCode === null) {
    const gone = new Promise((done) => server.once("close", done));
    try { process.kill(-server.pid); } catch (error) { if (error.code !== "ESRCH") throw error; }
    await gone;
  }
  rmSync(app, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function expect(what, got, wanted) {
  if (got !== wanted) throw new Error(`${what}: expected ${wanted}, got ${got}`);
}

async function until(what, look, log) {
  for (let i = 0; i < 120; i++) {
    const found = await look();
    if (found) return found;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`gave up waiting for ${what}\n${log()}`);
}
