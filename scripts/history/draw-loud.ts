// Draws a second kind of sample for the two labellers: the changes an arm reports, and a slice of the
// changes no arm reports. It needs every event of the half scored first (`classify.ts --all`).
//
//   node scripts/history/draw-loud.ts --round 2 [--corpus corpus-history] [--half development] [--seed <round>]
//                                     [--functions 240] [--events 2] [--quiet 60] [--chunk-size 40]
//
// Writes, under <corpus>/rounds/draw-<round>/<half>/, the same three things draw.ts writes: sample.json (what
// the scorer needs and a labeller must not see: the arms that reported each change, its weight, its
// repository), items-<n>.json and files/<id>/ (what a labeller reads).
//
// A change an earlier round already put before the labellers is drawn like any other and not written out
// again: sample.json names the round and id its labels are under.
// It prints counts and nothing an event says, so the held-out half stays unread by whoever runs it.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { random } from "../corpus/github.ts";
import { ARMS, DRAW_FROM, loudIn, type Scores } from "./arms.ts";
import type { Event, MinedRepo } from "./events.ts";
import { drawByScore } from "./sample.ts";
import { fitsTheRule, reader, writeItems } from "./shown.ts";

const { values } = parseArgs({
  options: {
    corpus: { type: "string", default: "corpus-history" },
    round: { type: "string" },
    half: { type: "string", default: "development" },
    seed: { type: "string" },
    functions: { type: "string", default: "240" },
    events: { type: "string", default: "2" },
    quiet: { type: "string", default: "60" },
    "chunk-size": { type: "string", default: "40" },
  },
});
if (values.round === undefined) throw new Error("Name the round to draw, with --round.");
if (values.half !== "development" && values.half !== "held-out") throw new Error("--half takes development or held-out.");

const rounds = `${values.corpus}/rounds`;
const dir = `${rounds}/draw-${values.round}/${values.half}`;
// Labels are written beside a sample. A second draw over it would leave them describing other events.
if (existsSync(dir)) throw new Error(`${dir} exists. A sample that may have been labelled is not drawn again: use another --round.`);

const manifest = JSON.parse(readFileSync(`${values.corpus}/manifest.json`, "utf8")) as { repos: { repo: string; split: string }[] };
const repos = new Set(manifest.repos.filter((entry) => entry.split === values.half).map((entry) => entry.repo));
const mined = readdirSync(`${values.corpus}/events`).map((file) => JSON.parse(readFileSync(`${values.corpus}/events/${file}`, "utf8")) as MinedRepo);
const population = mined.filter(({ repo }) => repos.has(repo)).flatMap((repo) => repo.events).filter(fitsTheRule);

const { scored, unscored } = JSON.parse(readFileSync(`${rounds}/population/${values.half}/scores.json`, "utf8")) as { scored: { id: string; scores: Scores }[]; unscored: string[] };
const scoresOf = new Map(scored.map((entry) => [entry.id, entry.scores]));
// An event without scores can be put in neither set, so it is left out and counted.
const events = population.filter((event) => scoresOf.has(event.id));

/** Where an earlier round's labels of an event are: that round's number and the id it gave the event. */
const labelled = new Map<string, { round: string; id: string }>();
for (const name of readdirSync(rounds)) {
  const earlier = /^draw-(.+)$/.exec(name)?.[1];
  const path = `${rounds}/${name}/${values.half}/sample.json`;
  if (earlier === undefined || !existsSync(path)) continue;
  for (const { id, event } of (JSON.parse(readFileSync(path, "utf8")) as { sample: { id: string; event: Event }[] }).sample) labelled.set(event.id, { round: earlier, id });
}

const options = { functions: Number(values.functions), eventsPerFunction: Number(values.events), quiet: Number(values.quiet) };
const seed = Number(values.seed ?? values.round);
const { drawn, counts } = drawByScore(events, (event) => loudIn(scoresOf.get(event.id)!), options, random(seed * 7919 + (values.half === "development" ? 0 : 1)));

// The id says which half and which round, and nothing else: not the repository, the commit, or the set.
const letter = values.half === "development" ? "d" : "h";
const sample = drawn.map((entry, at) => ({ id: `${letter}${values.round}-${at + 1}`, ...entry, ...(labelled.has(entry.event.id) && { labelledAs: labelled.get(entry.event.id)! }) }));
mkdirSync(dir, { recursive: true });
const { shown, close } = reader(values.corpus);
const { chunks, lineNotFound } = await writeItems(dir, sample.filter((entry) => !("labelledAs" in entry)), Number(values["chunk-size"]), shown);
close();
writeFileSync(`${dir}/sample.json`, `${JSON.stringify({ round: values.round, seed, split: values.half, options, drawFrom: DRAW_FROM, population: { events: events.length, unscored: population.length - events.length, ...counts }, sample }, null, 1)}\n`);

const range = (weights: number[]) => {
  const sorted = [...weights].sort((a, b) => a - b);
  return sorted.length === 0 ? "" : `${sorted[0]!.toFixed(1)} to ${sorted.at(-1)!.toFixed(1)}, median ${sorted[Math.floor(sorted.length / 2)]!.toFixed(1)}`;
};
const loud = sample.filter((entry) => entry.set === "loud");
console.table(
  ARMS.map((arm) => {
    const mine = loud.filter((entry) => entry.loudIn.includes(arm));
    return {
      arm,
      "drawn from": DRAW_FROM[arm],
      "events at or above": events.filter((event) => scoresOf.get(event.id)![arm] >= DRAW_FROM[arm]).length,
      drawn: mine.length,
      "they stand for": Math.round(mine.reduce((sum, entry) => sum + entry.weight, 0)),
      "labelled before": mine.filter((entry) => "labelledAs" in entry).length,
    };
  }),
);
console.table([
  {
    half: values.half,
    events: events.length,
    unscored: unscored.length,
    "loud events": counts.loud,
    "loud functions": counts.loudFunctions,
    "drawn loud": loud.length,
    "drawn quiet": sample.length - loud.length,
    "labelled before": sample.filter((entry) => "labelledAs" in entry).length,
    "to label": sample.filter((entry) => !("labelledAs" in entry)).length,
    repositories: new Set(sample.map((entry) => entry.event.repo)).size,
    "most from one repository": Math.max(0, ...[...Map.groupBy(sample, (entry) => entry.event.repo).values()].map((group) => group.length)),
    "loud weight": range(loud.map((entry) => entry.weight)),
    "line not found": lineNotFound,
    chunks,
  },
]);
console.log(`→ ${dir}`);
