import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isRobot, sendEvent, timed, type RequestNumbers } from "../events.ts";
import { ApiError } from "../http.ts";
import { shareRequest } from "../posthog.ts";

const took = () => vi.fn<typeof fetch>(async () => new Response("{}"));
const sent = (send: ReturnType<typeof took>) => JSON.parse(send.mock.calls[0]![1]!.body as string);

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T09:30:00Z") }));
afterEach(() => void vi.useRealTimers());

it("sends an event that hides the sender's address and place, whatever the app says", async () => {
  const send = took();
  expect(await sendEvent({ key: "phc_test", host: "https://example.com/" }, { event: "example.saved", who: "example", properties: { ms: 412, $ip: "203.0.113.7" } }, send)).toBe(true);
  expect(send.mock.calls[0]![0]).toBe("https://example.com/i/v0/e/");
  expect(sent(send)).toEqual({
    api_key: "phc_test", event: "example.saved", distinct_id: "example", timestamp: "2027-01-02T09:30:00.000Z",
    properties: { ms: 412, $process_person_profile: false, $geoip_disable: true, $ip: "0.0.0.0" },
  });
});

it("leaves profiles to an app that asks for them, and still hides the address", async () => {
  const send = took();
  await sendEvent({ key: "phc_test" }, { event: "$identify", who: "somebody", profile: true }, send);
  expect(sent(send).properties).toEqual({ $geoip_disable: true, $ip: "0.0.0.0" });
});

it("sends nothing without a key, and never throws", async () => {
  const send = took();
  expect(await sendEvent({ key: "" }, { event: "e", who: "w" }, send)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(await sendEvent({ key: "k" }, { event: "e", who: "w" }, async () => new Response("no", { status: 503 }))).toBe(false);
  expect(await sendEvent({ key: "k" }, { event: "e", who: "w" }, async () => { throw new TypeError("offline"); })).toBe(false);
});

it("knows a robot or a test from a person", () => {
  const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1";
  expect(isRobot({ userAgent: phone })).toBe(false);
  expect(isRobot({ userAgent: "Mozilla/5.0 (Linux; Android 11; CUBOT X50) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36" })).toBe(false);
  expect(isRobot({ userAgent: phone, webdriver: true })).toBe(true);
  expect(isRobot({ userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" })).toBe(true);
});

it("says how each request went and passes its answer or error on", async () => {
  const seen: RequestNumbers[] = [];
  const report = (numbers: RequestNumbers) => void seen.push(numbers);
  const slow = async (status: number) => { vi.setSystemTime(Date.now() + 1200); return new Response("x", { status }); };
  expect((await timed("GET /a", () => slow(404), report)).status).toBe(404);
  await timed("GET /b", async () => new Response("x", { status: 503 }), report);
  await expect(timed("GET /c", async () => { throw new Error("broke"); }, report)).rejects.toThrow("broke");
  await expect(timed("GET /d", async () => { throw new ApiError(401, "wrong_code", "No."); }, report)).rejects.toThrow("No.");
  expect(seen).toEqual([
    { route: "GET /a", status: 404, failed: false, ms: 1200 }, { route: "GET /b", status: 503, failed: true, ms: 0 }, { route: "GET /c", status: 500, failed: true, ms: 0 },
    { route: "GET /d", status: 401, failed: false, ms: 0 },
  ]);
});

it("answers even when the report goes wrong", async () => {
  const ok = async () => new Response("fine");
  expect(await (await timed("GET /a", ok, () => { throw new Error("no"); })).text()).toBe("fine");
  expect(await (await timed("GET /a", ok, async () => { throw new Error("no"); })).text()).toBe("fine");
  expect(await (await timed("GET /a", ok, () => new Promise(() => {}))).text()).toBe("fine");
});

it("adds requests to the day's totals for an app that shares only those", async () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.prepare("DELETE FROM shared_counts").run();
  await shareRequest(db, { route: "GET /secret", status: 200, failed: false, ms: 20 });
  await shareRequest(db, { route: "GET /secret", status: 500, failed: true, ms: 1000 });
  const { results } = await db.prepare("SELECT name, count FROM shared_counts ORDER BY name").all();
  expect(results).toEqual([{ name: "server.failed", count: 1 }, { name: "server.requests", count: 2 }, { name: "server.slow", count: 1 }]);
});
