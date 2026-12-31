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

/** Fewer goes than this say nothing, and neither do fewer than `EXPECTED` of what's being counted. */
const [ENOUGH, EXPECTED] = [100, 5];

/** How likely a gap this big is when there's no real difference, by the usual two-sided test of two shares. */
function chance(a: number, ofA: number, b: number, ofB: number): number {
  const both = (a + b) / (ofA + ofB);
  if (Math.min(ofA, ofB) * Math.min(both, 1 - both) < EXPECTED) return 1;
  const z = Math.abs(a / ofA - b / ofB) / Math.sqrt(both * (1 - both) * (1 / ofA + 1 / ofB)) / Math.SQRT2;
  // Abramowitz and Stegun 7.1.26, right to about seven places.
  const t = 1 / (1 + 0.3275911 * z);
  return Math.min(1, t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z));
}

type Group = { name: string; of: string[] };

/**
 * Reads an experiment whose versions were dealt like a shuffled pack, so each person met them all about as often. Read it once,
 * when it's over: looking early and stopping at a good moment picks a winner by luck far too often.
 *
 * It says what these people did with these goes. A few who tap a lot weigh more than many who don't, so with a handful of
 * people it says little about everybody else. A version that stays with a person has to count people instead, and this doesn't.
 *
 * `counts` holds only the days from `from` to `to`.
 */
export function read(e: Experiment, counts: Record<string, number>, today: string): Reading {
  const over = today > e.to;
  const kindOf = (v?: Version) => v?.kind ?? v?.name ?? "";
  const first = e.versions.find((v) => v.name === e.compareWith);
  if (!first) throw new Error(`${e.name} has no version called ${e.compareWith}.`);
  const versions: Group[] = e.versions.map(({ name }) => ({ name, of: [name] }));
  const names = [...new Set(e.versions.map(kindOf))];
  const kinds: Group[] = names.length > 1 && names.length < versions.length ? names.map((name) => ({ name, of: e.versions.filter((v) => kindOf(v) === name).map((v) => v.name) })) : [];
  // Every look is another chance to be fooled, so they share one in twenty between them, the kinds and the guards too.
  const looks = (versions.length - 1 + Math.max(0, kinds.length - 1)) * (1 + Object.keys(e.guards).length);
  const compare = (groups: Group[], base: string) => (groups.length ? rows(e, counts, groups, base, over ? 0.05 / looks : 0) : []);
  return { over, kinds: compare(kinds, kindOf(first)), versions: compare(versions, first.name) };
}

function rows(e: Experiment, counts: Record<string, number>, groups: Group[], first: string, limit: number): Row[] {
  const total = (group: Group, what: string) => group.of.reduce((sum, version) => sum + (counts[tryName(e, version, what)] ?? 0), 0);
  const base = groups.find((g) => g.name === first)!;
  const differs = (group: Group, what: string): -1 | 0 | 1 => {
    const [shown, baseShown, mine, theirs] = [total(group, e.shown), total(base, e.shown), total(group, what), total(base, what)];
    if (Math.min(shown, baseShown) < ENOUGH) return 0;
    if (mine > shown || theirs > baseShown) throw new Error(`${e.name} counted more "${what}" than goes, so one of the two is wrong.`);
    if (!(chance(mine, shown, theirs, baseShown) < limit)) return 0;
    return mine / shown > theirs / baseShown ? 1 : -1;
  };
  const read = groups.map((group): Row => {
    const row: Row = { name: group.name, shown: total(group, e.shown), decided: total(group, e.decides), verdict: "can't tell" };
    if (group === base) return row;
    const guard = Object.entries(e.guards).find(([what, worse]) => differs(group, what) === (worse === "more is worse" ? 1 : -1))?.[0];
    const way = differs(group, e.decides);
    return { ...row, verdict: guard || way < 0 ? "worse" : way > 0 ? "better" : "can't tell", ...(guard && { guard }) };
  });
  // When most of several beat the one they're compared with, that one is the dud and the rest are ordinary.
  const others = groups.length - 1;
  if (others < 2 || read.filter((r) => r.verdict === "better").length <= others / 2) return read;
  return read.map((r) => (r.name === first ? { ...r, verdict: "worse" } : r.verdict === "better" ? { ...r, verdict: "can't tell" } : r));
}
