import { nowIso } from "./http.ts";

/** What's left of an ExecutionContext when all you need is to finish something after answering. */
export type Later = Pick<ExecutionContext, "waitUntil">;

/** Finishes `work` after the answer has gone. If it fails, the log says so and nobody else notices. */
export const later = (exec: Later, work: Promise<unknown>): void => exec.waitUntil(work.catch((err) => console.error("after answering", err)));

/** Adds to a day's count: how many, per build. Never who. */
export const addOne = (db: D1Database, name: string, build = "api", many = 1): Promise<unknown> =>
  db
    .prepare("INSERT INTO event_counts (day, build, name, count) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(day, build, name) DO UPDATE SET count = count + ?4")
    .bind(nowIso().slice(0, 10), build, name, many)
    .run();
