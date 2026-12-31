import { nowIso } from "./http.ts";

/** Where daily totals go once the day is over. `key` is PostHog's project key, which is public. */
export type PostHog = { app: string; key?: string; host?: string };

/**
 * Adds one to a total PostHog will be told about, the day after. Call it only for somebody who knows PostHog gets totals.
 * PostHog never hears from a phone: no address, no time of day and no ID, so it can't tell who or how many people it was.
 */
export const share = (db: D1Database, name: string, many = 1): Promise<unknown> =>
  db
    .prepare("INSERT INTO shared_counts (day, name, count) VALUES (?1, ?2, ?3) ON CONFLICT(day, name) DO UPDATE SET count = count + ?3")
    .bind(nowIso().slice(0, 10), name, many)
    .run();

/** The same day and name always give the same ID, so PostHog keeps one when a send is tried again. */
async function sameId(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/**
 * Tells PostHog each finished day's totals, then forgets them. Run it every hour: a day that couldn't go waits for the next
 * run. Each total is an event called `<app>_count`, with its `name` and `count`.
 */
export async function sendShared(db: D1Database, { app, key, host = "https://us.i.posthog.com" }: PostHog): Promise<number> {
  if (!key) return 0;
  const today = nowIso().slice(0, 10);
  const { results } = await db
    .prepare("SELECT day, name, count FROM shared_counts WHERE day < ?1 ORDER BY day, name LIMIT 500")
    .bind(today)
    .all<{ day: string; name: string; count: number }>();
  if (!results.length) return 0;
  const batch = await Promise.all(
    results.map(async ({ day, name, count }) => ({
      event: `${app}_count`,
      uuid: await sameId(`${app} ${day} ${name}`),
      timestamp: `${day}T12:00:00Z`,
      distinct_id: `${app}-app`,
      properties: { name, count, $process_person_profile: false, $geoip_disable: true, $ip: "0.0.0.0" },
    })),
  );
  const answer = await fetch(`${host}/batch/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: key, batch }),
  });
  if (!answer.ok) throw new Error(`PostHog said ${answer.status}`);
  await db.batch(results.map(({ day, name }) => db.prepare("DELETE FROM shared_counts WHERE day = ?1 AND name = ?2").bind(day, name)));
  return results.length;
}
