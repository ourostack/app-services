import { HIDDEN, POSTHOG_HOST } from "./events.ts";
import type { RequestNumbers } from "./events.ts";
import { nowIso } from "./http.ts";

/** Where daily totals go once the day is over. `key` is PostHog's project key, which is public. */
export type PostHog = { app: string; key?: string; host?: string };

/**
 * Adds one to a total PostHog will be told about, once the day is over. Call it only for somebody who knows PostHog gets
 * totals, and only with a name from a list of your own, never something a person typed. PostHog never hears from a phone, so
 * it gets no address, no time of day and no ID. A total of one is still one person.
 */
export const share = (db: D1Database, name: string, many = 1): Promise<unknown> =>
  db
    .prepare("INSERT INTO shared_counts (day, name, count) VALUES (?1, ?2, ?3) ON CONFLICT(day, name) DO UPDATE SET count = count + ?3, sent = 0")
    .bind(nowIso().slice(0, 10), name, many)
    .run();

/** What `shareRequest` counts, for an app that shares only names from a list. */
export const REQUEST_NAMES = ["server.requests", "server.failed", "server.slow"] as const;

/** How long a request may take before `shareRequest` calls it slow, in milliseconds. */
const SLOW = 1000;

/** Adds one request to the day's totals, for an app that sends PostHog only those: how many, how many failed, how many were slow. */
export const shareRequest = (db: D1Database, { failed, ms }: RequestNumbers): Promise<unknown> =>
  Promise.all([share(db, "server.requests"), failed && share(db, "server.failed"), ms >= SLOW && share(db, "server.slow")]);

/** The same day and name always give the same ID, so PostHog keeps one when a send is tried again. */
async function sameId(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/** How long a day that went is kept. PostHog can say yes and keep nothing, such as when an account is over its limit. */
const KEEP_DAYS = 35;

/**
 * Tells PostHog each finished day's totals. Run it every hour: a day that couldn't go waits for the next run, and one that
 * changed after it went goes again and takes the old one's place. Each total is an event called `<app>_count`, with its `name`
 * and `count`. To send days again, set `sent` back to 0.
 */
export async function sendShared(db: D1Database, { app, key, host = POSTHOG_HOST }: PostHog): Promise<number> {
  if (!key) return 0;
  await db.prepare("DELETE FROM shared_counts WHERE sent = 1 AND day < ?1").bind(new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10)).run();
  // An hour after midnight, so nothing from the day before is still being written.
  const today = new Date(Date.now() - 3_600_000).toISOString().slice(0, 10);
  const { results } = await db
    .prepare("SELECT day, name, count FROM shared_counts WHERE day < ?1 AND sent = 0 ORDER BY day, name LIMIT 500")
    .bind(today)
    .all<{ day: string; name: string; count: number }>();
  if (!results.length) return 0;
  const batch = await Promise.all(
    results.map(async ({ day, name, count }) => ({
      event: `${app}_count`,
      uuid: await sameId(`${app} ${day} ${name}`),
      timestamp: `${day}T12:00:00Z`,
      distinct_id: `${app}-app`,
      properties: { name, count, $process_person_profile: false, ...HIDDEN },
    })),
  );
  const answer = await fetch(`${host}/batch/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: key, batch }),
  });
  if (!answer.ok) throw new Error(`PostHog said ${answer.status}`);
  // Only what was sent: one added to meanwhile goes again.
  await db.batch(results.map(({ day, name, count }) => db.prepare("UPDATE shared_counts SET sent = 1 WHERE day = ?1 AND name = ?2 AND count = ?3").bind(day, name, count)));
  return results.length;
}
