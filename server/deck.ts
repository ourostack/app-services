import type { Version } from "./experiment.ts";

/** What's left of the pack, and what came last. Keep it between goes. */
export type Deck = { left: string[]; last?: string };

/**
 * The next version, dealt from a shuffled pack: each comes once before any comes again, so all get a fair go with the same
 * people. Never the same twice running, and not two of a kind either when there's a choice.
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
  const find = (name?: string) => versions.find((v) => v.name === name);
  const last = find(deck.last);
  const next = left.find((name) => name !== deck.last && (!last?.kind || find(name)?.kind !== last.kind)) ?? left.find((name) => name !== deck.last) ?? left[0];
  return next ? { version: find(next), deck: { left: left.filter((name) => name !== next), last: next } } : { deck: { left: [] } };
}
