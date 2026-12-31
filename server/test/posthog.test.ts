import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendShared, share } from "../posthog.ts";

const db = (env as unknown as { DB: D1Database }).DB;
const to = { app: "example", key: "phc_test" };
const waiting = async () => (await db.prepare("SELECT day, name, count, sent FROM shared_counts ORDER BY day, name").all()).results;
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
  day("2027-01-03T01:17:00");
  await share(db, "opened");
  expect(await sendShared(db, to)).toBe(2);
  expect(await waiting()).toEqual([
    { day: "2027-01-02", name: "opened", count: 3, sent: 1 }, { day: "2027-01-02", name: "saved", count: 1, sent: 1 }, { day: "2027-01-03", name: "opened", count: 1, sent: 0 },
  ]);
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
  day("2027-01-03T01:17:00");
  await expect(sendShared(db, to)).rejects.toThrow("503");
  expect(await waiting()).toHaveLength(2);
  expect(await sendShared(db, to)).toBe(2);
  expect(fetched.mock.calls[1]![1]!.body).toBe(fetched.mock.calls[0]![1]!.body);
});

it("waits an hour after midnight, and sends a day again when it changed while it was going", async () => {
  const sent: number[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(init!.body as string).batch[0].properties.count);
    if (sent.length === 1) {
      day("2027-01-02T23:59:59");
      await share(db, "opened");
      day("2027-01-03T01:17:00");
    }
    return new Response("{}");
  });
  day("2027-01-03T00:59:00");
  expect(await sendShared(db, to)).toBe(0);
  day("2027-01-03T01:17:00");
  expect(await sendShared(db, to)).toBe(2);
  expect(await sendShared(db, to)).toBe(1);
  expect(sent).toEqual([3, 4]);
});

it("forgets a day five weeks after it went, and never one that hasn't", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
  await db.prepare("INSERT INTO shared_counts (day, name, count, sent) VALUES ('2026-11-01', 'opened', 5, 1)").run();
  day("2027-01-03T01:17:00");
  await sendShared(db, to);
  expect((await waiting()).map((row) => row.day)).toEqual(["2027-01-02", "2027-01-02"]);
  // Nothing new has to be waiting for an old one to go.
  day("2027-03-01T01:17:00");
  expect(await sendShared(db, to)).toBe(0);
  expect(await waiting()).toEqual([]);
});

it("sends nothing without a key", async () => {
  const fetched = vi.spyOn(globalThis, "fetch");
  day("2027-01-03T01:17:00");
  expect(await sendShared(db, { app: "example" })).toBe(0);
  expect(fetched).not.toHaveBeenCalled();
  expect(await waiting()).toHaveLength(2);
});
