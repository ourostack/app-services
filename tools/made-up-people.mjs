// Tries an experiment on made-up people before real ones: does it find a difference that's there, and keep quiet when there's none?
//
//   node tools/made-up-people.mjs <experiment.json> [--people 5,12,50,200] [--weeks 13] [--goes 10] [--runs 1000]
//
// It deals and reads with the real code in server/. Everybody's own habit of saying yes differs a lot, and so does what they
// like: some find a line twice as good as others do, even when it's no better on the whole.
import { readFileSync } from "node:fs";
import { deal } from "../server/deck.ts";
import { read, tryName } from "../server/experiment.ts";

const option = (name, otherwise) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? otherwise : process.argv[at + 1];
};
const experiment = JSON.parse(readFileSync(process.argv[2], "utf8"));
const [weeks, goes, runs] = [Number(option("weeks", 13)), Number(option("goes", 10)), Number(option("runs", 1000))];

let seed = 20261231;
/** The same numbers every time, so a result can be checked. */
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
const gamma = (shape) => {
  if (shape < 1) return gamma(shape + 1) * random() ** (1 / shape);
  const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = normal(), v = (1 + c * x) ** 3;
    if (v > 0 && Math.log(1 - random()) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
};

/** Everybody's totals after `weeks`. `times(version)` is how much likelier than usual it gets a yes. */
function live(people, times) {
  const counts = {};
  const add = (version, what) => { const name = tryName(experiment, version, what); counts[name] = (counts[name] ?? 0) + 1; };
  for (let i = 0; i < people; i++) {
    const a = gamma(0.8), yes = a / (a + gamma(3.2)), taste = experiment.versions.map(() => Math.exp(0.35 * normal())), many = Math.round((gamma(1.2) / 1.2) * goes * weeks);
    let deck;
    for (let n = 0; n < many; n++) {
      const dealt = deal(experiment.versions, deck, random);
      deck = dealt.deck;
      const { name, kind } = dealt.version;
      add(name, experiment.shown);
      if (random() < Math.min(1, yes * times(name, kind) * taste[experiment.versions.indexOf(dealt.version)])) add(name, experiment.decides);
      for (const guard of Object.keys(experiment.guards)) if (random() < yes / 2) add(name, guard);
    }
  }
  return read(experiment, counts, "9999-12-31");
}

const other = experiment.versions.findLast((v) => v.name !== experiment.compareWith);
const tries = [
  ["no real difference", () => 1, () => false],
  ["one gets twice as many", (name) => (name === other.name ? 2 : 1), (r) => r.versions.find((v) => v.name === other.name).verdict === "better"],
  ["one gets half as many", (name) => (name === other.name ? 0.5 : 1), (r) => r.versions.find((v) => v.name === other.name).verdict === "worse"],
  ...(other.kind ? [["one kind gets half as many again", (_, kind) => (kind === other.kind ? 1.5 : 1), (r) => r.kinds.find((k) => k.name === other.kind)?.verdict === "better"]] : []),
];
console.log("people  what's true                        found it   said \"can't tell\" about everything");
for (const people of option("people", "5,12,50,200").split(",").map(Number)) {
  for (const [title, times, found] of tries) {
    let [right, quiet] = [0, 0];
    for (let run = 0; run < runs; run++) {
      const result = live(people, times);
      if (found(result)) right++;
      if ([...result.versions, ...result.kinds].every((row) => row.verdict === "can't tell")) quiet++;
    }
    const share = (n) => `${Math.round((100 * n) / runs)}%`;
    console.log(`${String(people).padEnd(8)}${title.padEnd(35)}${(title === "no real difference" ? "-" : share(right)).padEnd(11)}${share(quiet)}`);
  }
}
