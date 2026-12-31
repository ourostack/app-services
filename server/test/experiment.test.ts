import { describe, expect, it } from "vitest";
import { deal, type Deck } from "../deck.ts";
import { read, tryName, tryNames, type Experiment } from "../experiment.ts";
import deals from "./deals.json";
import file from "./nudge.json";

const nudge = file as Experiment;
const after = "2027-04-03";
/** 400 goes each, with how many were tapped, turned it off and logged one. */
const counts = (rows: Record<string, [tapped: number, off?: number, logged?: number]>) =>
  Object.fromEntries(Object.entries(rows).flatMap(([version, [tapped, off = 8, logged = 80]]) =>
    Object.entries({ shown: 400, tapped, off, logged }).map(([what, count]) => [tryName(nudge, version, what), count])));
const verdicts = (rows: Parameters<typeof counts>[0], today = after) => Object.fromEntries(read(nudge, counts(rows), today).versions.map((v) => [v.name, v.guard ?? v.verdict]));

describe("a shuffled pack", () => {
  it.each(deals as { name: string; versions: { name: string; kind?: string }[]; random: number[]; start?: Deck; dealt: string[] }[])("$name", ({ versions, random, start, dealt }) => {
    let [deck, at] = [start, 0];
    expect(dealt.map(() => {
      const next = deal(versions, deck, () => random[at++ % random.length]!);
      deck = next.deck;
      return next.version?.name;
    })).toEqual(dealt);
  });

  it("has nothing to deal from no versions", () => expect(deal([]).version).toBeUndefined());
});

describe("reading an experiment", () => {
  it("names only what it counts", () => {
    expect(tryNames(nudge)).toHaveLength(12);
    expect(tryNames(nudge)).toContain("try.nudge.silly.logged");
  });

  it("says better, worse or can't tell", () => {
    expect(verdicts({ plain: [80], silly: [150], sillier: [84] })).toEqual({ plain: "can't tell", silly: "better", sillier: "can't tell" });
    expect(verdicts({ plain: [80], silly: [30], sillier: [84] })).toMatchObject({ silly: "worse" });
  });

  it("can't tell before it's over, or from too few goes", () => {
    expect(verdicts({ plain: [80], silly: [150], sillier: [84] }, "2027-04-02")).toMatchObject({ silly: "can't tell" });
    const few = { [tryName(nudge, "plain", "shown")]: 60, [tryName(nudge, "silly", "shown")]: 60, [tryName(nudge, "silly", "tapped")]: 55 };
    expect(read(nudge, few, after).versions.every((v) => v.verdict === "can't tell")).toBe(true);
    expect(read(nudge, {}, after).versions.every((v) => v.verdict === "can't tell")).toBe(true);
  });

  it("doesn't let a version win by annoying people", () => {
    expect(verdicts({ plain: [80], silly: [150, 60], sillier: [150, 8, 20] })).toMatchObject({ silly: "off", sillier: "logged" });
  });

  it("calls the one they're compared with the dud when the rest beat it", () => {
    expect(verdicts({ plain: [40], silly: [110], sillier: [112] })).toEqual({ plain: "worse", silly: "can't tell", sillier: "can't tell" });
  });

  it("reads kinds too, which have more goes each", () => {
    const { kinds } = read(nudge, counts({ plain: [80], silly: [115], sillier: [117] }), after);
    expect(kinds).toEqual([{ name: "plain", shown: 400, decided: 80, verdict: "can't tell" }, { name: "silly", shown: 800, decided: 232, verdict: "better" }]);
  });

  it("lets one of two win", () => {
    const two = { ...nudge, versions: nudge.versions.slice(0, 2) };
    expect(read(two, counts({ plain: [40], silly: [90] }), after)).toMatchObject({ kinds: [], versions: [{ verdict: "can't tell" }, { verdict: "better" }] });
  });

  it("isn't fooled by something too rare to judge, and says when a count can't be right", () => {
    expect(verdicts({ plain: [80, 0], silly: [80, 6], sillier: [80, 0] })).toMatchObject({ silly: "can't tell" });
    expect(() => verdicts({ plain: [80], silly: [401], sillier: [80] })).toThrow("more \"tapped\" than goes");
    expect(() => read({ ...nudge, compareWith: "gone" }, {}, after)).toThrow("no version called gone");
  });
});
