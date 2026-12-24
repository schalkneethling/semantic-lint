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
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { limits } from "../../src/rules/limits.ts";
import { random } from "../corpus/github.ts";
import { type Event, type MinedRepo, unitsOf } from "./events.ts";
import { drawEvents } from "./sample.ts";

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
const root = `${values.corpus}/rounds/draw-${values.round}`;
// Labels are written beside a sample. A second draw over it would leave them describing other events.
if (existsSync(root)) throw new Error(`${root} exists. A sample that may have been labelled is not drawn again: use another --round.`);

const manifest = JSON.parse(readFileSync(`${values.corpus}/manifest.json`, "utf8")) as { repos: { repo: string; split: (typeof SPLITS)[number] }[] };
const mined = readdirSync(`${values.corpus}/events`).map((file) => JSON.parse(readFileSync(`${values.corpus}/events/${file}`, "utf8")) as MinedRepo);

/** One version of a file, read from the clone the event was mined from. */
const fileAt = (event: Event, commit: string, path: string) =>
  execFileSync("git", ["-C", `${values.corpus}/clones/${event.repo.replace("/", "__")}`, "show", `${commit}:${path}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

/** The first line of the function's documentation comment in one version of its file. */
async function lineOf(path: string, source: string, event: Event, body: string): Promise<number | undefined> {
  const { units } = await unitsOf(path, source);
  return [...units.values()].find((unit) => unit.name === event.name && unit.container === event.container && unit.body === body)?.line;
}

/** The lines a change took out of a body (`-`) and put in (`+`), with three unchanged lines around each run. */
const scratch = mkdtempSync(join(tmpdir(), "history-draw-"));
function changeOf(event: Event): string {
  const [before, after] = [join(scratch, "before"), join(scratch, "after")];
  writeFileSync(before, `${event.bodyBefore}\n`);
  writeFileSync(after, `${event.bodyAfter}\n`);
  // `diff` exits with 1 when the files differ, which is every time here. The first two lines name the files.
  return spawnSync("diff", ["-U3", before, after], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).stdout.split("\n").slice(2).join("\n");
}

const summary = [];
for (const split of SPLITS) {
  const repos = new Set(manifest.repos.filter((entry) => entry.split === split).map((entry) => entry.repo));
  const all = mined.filter(({ repo }) => repos.has(repo)).flatMap((repo) => repo.events);
  // The rule sends the first `limits.codeChars` characters of a body. A change beyond that is one no arm
  // of the experiment is shown, so a function longer than the limit on either side is left out and counted.
  const events = all.filter((event) => Math.max(event.bodyBefore.length, event.bodyAfter.length) <= limits.codeChars);
  // Each half has its own run of random numbers, so that redrawing one cannot move the other.
  const { drawn, cells } = drawEvents(events, options, random(seed * 7919 + SPLITS.indexOf(split)));
  const dir = `${root}/${split}`;
  mkdirSync(dir, { recursive: true });

  const sample = [];
  const items = [];
  for (const [at, { event, set, weight }] of drawn.entries()) {
    // The id says which half and nothing else: not the repository, the commit, or the set.
    const id = `${split === "development" ? "d" : "h"}${at + 1}`;
    const files = { before: `${dir}/files/${id}/before${extname(event.pathBefore)}`, after: `${dir}/files/${id}/after${extname(event.path)}` };
    const [before, after] = [fileAt(event, event.parent, event.pathBefore), fileAt(event, event.sha, event.path)];
    mkdirSync(`${dir}/files/${id}`, { recursive: true });
    writeFileSync(files.before, before);
    writeFileSync(files.after, after);
    sample.push({ id, set, weight, event });
    items.push({
      id,
      name: event.name,
      documentation: event.documentation,
      bodyBefore: event.bodyBefore,
      bodyAfter: event.bodyAfter,
      change: changeOf(event),
      before: { file: files.before, line: await lineOf(event.pathBefore, before, event, event.bodyBefore) },
      after: { file: files.after, line: await lineOf(event.path, after, event, event.bodyAfter) },
    });
  }

  writeFileSync(`${dir}/sample.json`, `${JSON.stringify({ round: values.round, seed, split, options, population: { events: events.length, flagged: events.filter((event) => event.flagged).length, tooLong: all.length - events.length }, cells, sample }, null, 1)}\n`);
  const size = Number(values["chunk-size"]);
  const chunks = Math.ceil(items.length / size);
  for (let n = 0; n < chunks; n++) writeFileSync(`${dir}/items-${n}.json`, `${JSON.stringify(items.slice(n * size, (n + 1) * size), null, 1)}\n`);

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
    "line not found": items.filter((item) => item.before.line === undefined || item.after.line === undefined).length,
    chunks,
  });
}
rmSync(scratch, { recursive: true });
console.table(summary);
console.log(`→ ${root}`);
