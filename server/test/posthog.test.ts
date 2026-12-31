import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendShared, share } from "../posthog.ts";

const db = (env as unknown as { DB: D1Database }).DB;
const to = { app: "example", key: "phc_test" };
const waiting = async () => (await db.prepare("SELECT day, name, count FROM shared_counts ORDER BY day, name").all()).results;
const day = (at: string) => vi.setSystemTime(new Date(`${at}Z`));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await db.prepare("DELETE FROM shared_counts").run();
  day("2027-01-02T09:30:00");
  await share(db, "opened");
  await share(db, "opened", 2);
  await share(db, "saved");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("tells PostHog a finished day's totals once, with nothing about who, where or when", async () => {
  const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
  expect(await sendShared(db, to)).toBe(0);
  day("2027-01-03T00:17:00");
  await share(db, "opened");
  expect(await sendShared(db, to)).toBe(2);
  expect(await waiting()).toEqual([{ day: "2027-01-03", name: "opened", count: 1 }]);
  expect(await sendShared(db, to)).toBe(0);
  expect(fetched).toHaveBeenCalledTimes(1);
  const { batch } = JSON.parse(fetched.mock.calls[0]![1]!.body as string);
  expect(batch).toEqual(["opened", "saved"].map((name, i) => ({
    event: "example_count", uuid: expect.stringMatching(/^[0-9a-f-]{36}$/), timestamp: "2027-01-02T12:00:00Z", distinct_id: "example-app",
    properties: { name, count: [3, 1][i], $process_person_profile: false, $geoip_disable: true, $ip: "0.0.0.0" },
  })));
});

it("keeps a day PostHog didn't take, and sends it again under the same IDs", async () => {
  const answers = [new Response("no", { status: 503 }), new Response("{}")];
  const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => answers.shift()!);
  day("2027-01-03T00:17:00");
  await expect(sendShared(db, to)).rejects.toThrow("503");
  expect(await waiting()).toHaveLength(2);
  expect(await sendShared(db, to)).toBe(2);
  expect(fetched.mock.calls[1]![1]!.body).toBe(fetched.mock.calls[0]![1]!.body);
});

it("sends nothing without a key", async () => {
  const fetched = vi.spyOn(globalThis, "fetch");
  day("2027-01-03T00:17:00");
  expect(await sendShared(db, { app: "example" })).toBe(0);
  expect(fetched).not.toHaveBeenCalled();
  expect(await waiting()).toHaveLength(2);
});
