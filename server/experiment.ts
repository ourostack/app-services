/** One version of the thing being tried. `kind` groups versions that are alike, which shows a difference sooner. */
export type Version = { name: string; kind?: string; words?: string };

/** An experiment, written before it starts. The app deals its versions, the server takes only its names, and `read` ends it. */
export type Experiment = {
  name: string;
  question: string;
  guess: string;
  /** What counts as one go, such as `shown`. */
  shown: string;
  /** What decides it, out of all goes, such as `tapped`. */
  decides: string;
  /** What mustn't get worse, and which way is worse. */
  guards: Record<string, "more is worse" | "less is worse">;
  /** The version the others are compared with. */
  compareWith: string;
  /** The first and last day it counts, in UTC. */
  from: string;
  to: string;
  versions: Version[];
};

/** What an app counts for a version, such as `try.pooping-lines.throne.tapped`. */
export const tryName = (experiment: Pick<Experiment, "name">, version: string, what: string): string => `try.${experiment.name}.${version}.${what}`;

/** Every name an experiment can count, for a server that takes only names it knows. */
export const tryNames = (e: Experiment): string[] =>
  e.versions.flatMap(({ name }) => [e.shown, e.decides, ...Object.keys(e.guards)].map((what) => tryName(e, name, what)));

export type Verdict = "better" | "worse" | "can't tell";
export type Row = { name: string; shown: number; decided: number; verdict: Verdict; guard?: string };
export type Reading = { over: boolean; kinds: Row[]; versions: Row[] };

/** Fewer goes than this say nothing. */
const ENOUGH = 100;

/** How likely a gap this big is when there's no real difference, by the usual two-sided test of two shares. */
function chance(a: number, ofA: number, b: number, ofB: number): number {
  const [p, q] = [a / ofA, b / ofB];
  const spread = Math.sqrt((p * (1 - p)) / ofA + (q * (1 - q)) / ofB);
  if (spread === 0) return 1;
  const z = Math.abs(p - q) / spread / Math.SQRT2;
  // Abramowitz and Stegun 7.1.26, right to about seven places.
  const t = 1 / (1 + 0.3275911 * z);
  return Math.min(1, t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z));
}

/**
 * Reads an experiment whose versions were dealt like a shuffled pack, so each person met them all about as often. Read it once,
 * when it's over: looking early and stopping at a good moment picks a winner by luck about one time in three.
 *
 * A version that stays with a person has to count people instead, and this doesn't do that.
 */
export function read(e: Experiment, counts: Record<string, number>, today: string): Reading {
  const over = today > e.to;
  const kindOf = (name: string) => e.versions.find((v) => v.name === name)?.kind ?? name;
  const kinds = [...new Set(e.versions.map((v) => kindOf(v.name)))].map((name) => ({ name, of: e.versions.filter((v) => kindOf(v.name) === name).map((v) => v.name) }));
  const versions = e.versions.map(({ name }) => ({ name, of: [name] }));
  return {
    over,
    kinds: kinds.length > 1 && kinds.length < versions.length ? compare(e, counts, kinds, kindOf(e.compareWith), over) : [],
    versions: compare(e, counts, versions, e.compareWith, over),
  };
}

function compare(e: Experiment, counts: Record<string, number>, groups: { name: string; of: string[] }[], first: string, over: boolean): Row[] {
  const total = (of: string[], what: string) => of.reduce((sum, version) => sum + (counts[tryName(e, version, what)] ?? 0), 0);
  const base = groups.find((g) => g.name === first);
  if (!base) throw new Error(`${e.name} has no version called ${first}.`);
  const others = groups.length - 1;
  // Every look is another chance to be fooled, so they share one in twenty between them.
  const looks = others * (1 + Object.keys(e.guards).length);
  const baseShown = total(base.of, e.shown);
  const differs = (group: { of: string[] }, what: string): -1 | 0 | 1 => {
    const shown = total(group.of, e.shown);
    const [mine, theirs] = [total(group.of, what), total(base.of, what)];
    if (!over || Math.min(shown, baseShown) < ENOUGH || chance(mine, shown, theirs, baseShown) >= 0.05 / looks) return 0;
    return mine / shown > theirs / baseShown ? 1 : -1;
  };
  const rows = groups.map((group): Row => {
    const row: Row = { name: group.name, shown: total(group.of, e.shown), decided: total(group.of, e.decides), verdict: "can't tell" };
    if (group === base) return row;
    const guard = Object.entries(e.guards).find(([what, worse]) => differs(group, what) === (worse === "more is worse" ? 1 : -1))?.[0];
    const way = differs(group, e.decides);
    return { ...row, verdict: guard || way < 0 ? "worse" : way > 0 ? "better" : "can't tell", ...(guard && { guard }) };
  });
  // When most of them beat the one they're compared with, that one is the dud and the rest are ordinary.
  if (rows.filter((r) => r.verdict === "better").length > others / 2) {
    return rows.map((r) => (r.name === first ? { ...r, verdict: "worse" } : r.verdict === "better" ? { ...r, verdict: "can't tell" } : r));
  }
  return rows;
}
