import type { Version } from "./experiment.ts";

/** What's left of the pack, and what came last. Keep it between goes. */
export type Deck = { left: string[]; last?: string };

/**
 * The next version, dealt from a shuffled pack: each comes once before any comes again, so all get a fair go with the same
 * people. Never the same twice running, unless it's the only one.
 */
export function deal(versions: Version[], deck: Deck = { left: [] }, random: () => number = Math.random): { version?: Version; deck: Deck } {
  let left = deck.left.filter((name) => versions.some((v) => v.name === name));
  if (!left.length) {
    left = versions.map((v) => v.name);
    for (let i = left.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [left[i], left[j]] = [left[j]!, left[i]!];
    }
  }
  const next = left.find((name) => name !== deck.last) ?? left[0];
  return next ? { version: versions.find((v) => v.name === next), deck: { left: left.filter((name) => name !== next), last: next } } : { deck: { left: [], last: deck.last } };
}
