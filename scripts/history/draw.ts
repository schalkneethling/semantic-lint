// Step 2 of the doc-drift experiment: draws the mined events a pair of model labellers read (one Opus and
// one Fable agent, each following labeller.md), one sample for each half of the corpus.
//
//   node scripts/history/draw.ts [--corpus corpus-history] [--round 1] [--seed <round>] [--functions 12]
//                                [--events 2] [--chunk-size 40]
//
// Writes, under <corpus>/rounds/draw-<round>/<half>/:
//   sample.json     what the scorer needs and a labeller must not see: which events history flagged, the
//                   later edit to the documentation, the repository, and each event's weight
//   items-<n>.json  what a labeller reads: the documentation, the function before and after, the lines
//                   that differ, and where to find both in the two versions of the file
//   files/<id>/     the file as it was before the change and as the change left it
//
// A function whose body is longer than the rule sends (`limits.codeChars`) is not drawn.
// It prints counts and nothing an event says, so the held-out half stays unread by whoever runs it.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { random } from "../corpus/github.ts";
import type { MinedRepo } from "./events.ts";
import { drawEvents } from "./sample.ts";
import { assertChunkSize, clonesOf, fitsTheRule, reader, writeItems } from "./shown.ts";

const { values } = parseArgs({
  options: {
    corpus: { type: "string", default: "corpus-history" },
    round: { type: "string", default: "1" },
    seed: { type: "string" },
    functions: { type: "string", default: "12" },
    events: { type: "string", default: "2" },
    "chunk-size": { type: "string", default: "40" },
  },
});

const SPLITS = ["development", "held-out"] as const;
const options = { functionsPerRepo: Number(values.functions), eventsPerFunction: Number(values.events) };
const seed = Number(values.seed ?? values.round);
const chunkSize = Number(values["chunk-size"]);
assertChunkSize(chunkSize);
const root = `${values.corpus}/rounds/draw-${values.round}`;
// Labels are written beside a sample. A second draw over it would leave them describing other events.
if (existsSync(root)) throw new Error(`${root} exists. A sample that may have been labelled is not drawn again: use another --round.`);

const manifest = JSON.parse(readFileSync(`${values.corpus}/manifest.json`, "utf8")) as { repos: { repo: string; split: (typeof SPLITS)[number] }[] };
const mined = readdirSync(`${values.corpus}/events`).map((file) => JSON.parse(readFileSync(`${values.corpus}/events/${file}`, "utf8")) as MinedRepo);

const { shown, close } = reader(clonesOf(values.corpus));

const summary = [];
for (const split of SPLITS) {
  const repos = new Set(manifest.repos.filter((entry) => entry.split === split).map((entry) => entry.repo));
  const all = mined.filter(({ repo }) => repos.has(repo)).flatMap((repo) => repo.events);
  // A function longer than the rule sends is left out and counted.
  const events = all.filter(fitsTheRule);
  // Each half has its own run of random numbers, so that redrawing one cannot move the other.
  const { drawn, cells } = drawEvents(events, options, random(seed * 7919 + SPLITS.indexOf(split)));
  const dir = `${root}/${split}`;
  mkdirSync(dir, { recursive: true });

  // The id says which half and nothing else: not the repository, the commit, or the set.
  const sample = drawn.map(({ event, set, weight }, at) => ({ id: `${split === "development" ? "d" : "h"}${at + 1}`, set, weight, event }));
  const { chunks, lineNotFound } = await writeItems(dir, sample, chunkSize, shown);
  writeFileSync(`${dir}/sample.json`, `${JSON.stringify({ round: values.round, seed, split, options, population: { events: events.length, flagged: events.filter((event) => event.flagged).length, tooLong: all.length - events.length }, cells, sample }, null, 1)}\n`);

  const of = (set: "flagged" | "random") => drawn.filter((item) => item.set === set);
  const weights = (set: "flagged" | "random") => of(set).map((item) => item.weight).sort((a, b) => a - b);
  const range = (sorted: number[]) => (sorted.length === 0 ? "" : `${Math.round(sorted[0]!)} to ${Math.round(sorted.at(-1)!)}, median ${Math.round(sorted[Math.floor(sorted.length / 2)]!)}`);
  summary.push({
    half: split,
    events: events.length,
    "too long": all.length - events.length,
    flagged: events.filter((event) => event.flagged).length,
    "drawn flagged": of("flagged").length,
    "drawn random": of("random").length,
    repositories: new Set(drawn.map((item) => item.event.repo)).size,
    "most from one repository": Math.max(0, ...[...Map.groupBy(drawn, (item) => item.event.repo).values()].map((group) => group.length)),
    "flagged weight": range(weights("flagged")),
    "random weight": range(weights("random")),
    "line not found": lineNotFound,
    chunks,
  });
}
close();
console.table(summary);
console.log(`→ ${root}`);
