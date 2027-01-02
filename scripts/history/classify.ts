// Step 3 of the doc-drift experiment: gives a change one score per arm (see arms.ts).
//
//   varlock run -- node scripts/history/classify.ts [--corpus corpus-history] [--half development] [--round 1]
//   varlock run -- node scripts/history/classify.ts --all [--half development]
//   node scripts/history/classify.ts --cache-only …      re-read after a change to code; asks nothing
//
// With --round it scores a drawn sample: it reads <corpus>/rounds/draw-<round>/<half>/items-<n>.json, the
// files a labeller reads, and writes scores.json beside them. With --all it scores every mined event of the
// half, read from the clones, and writes <corpus>/rounds/population/<half>/scores.json, keyed by event id.
// Either way it reads nothing a labeller is not shown: not which changes history flagged, and no label.
// It prints counts and nothing a change says, so the held-out half stays unread by whoever runs it.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { AnswerCache } from "../../src/engine/cache.ts";
import { createAsk, MODEL, type Ask } from "../../src/engine/client.ts";
import rule from "../../src/rules/code/doc-matches-function-next.ts";
import { paced } from "../corpus/paced.ts";
import { ARMS } from "./arms.ts";
import type { MinedRepo } from "./events.ts";
import { type Input, inputOf, type Scored, scorer } from "./scorer.ts";
import { clonesOf, fitsTheRule, reader, type Shown } from "./shown.ts";

const { values } = parseArgs({
  options: {
    corpus: { type: "string", default: "corpus-history" },
    round: { type: "string", default: "1" },
    half: { type: "string", default: "development" },
    all: { type: "boolean", default: false },
    "cache-only": { type: "boolean", default: false },
  },
});

const cacheOnly = values["cache-only"];
const cache = new AnswerCache(".semantic-lint-cache");
const ask: Ask = cacheOnly ? async () => Promise.reject(new Error("cache-only")) : paced(createAsk());
// Changes held in memory at once, each with two whole files.
const BATCH = 64;

const { score, stats } = scorer({ cache, ask, cacheOnly });
const scored: Scored[] = [];
const unscored: string[] = [];

/** Scores one batch and keeps what came of it after the batches before. */
async function scoreBatch(inputs: Input[]): Promise<void> {
  const batch = await score(inputs);
  scored.push(...batch.scored);
  unscored.push(...batch.unscored);
}

let dir: string;
let total: number;
if (values.all) {
  dir = `${values.corpus}/rounds/population/${values.half}`;
  const manifest = JSON.parse(readFileSync(`${values.corpus}/manifest.json`, "utf8")) as { repos: { repo: string; split: string }[] };
  const repos = new Set(manifest.repos.filter((entry) => entry.split === values.half).map((entry) => entry.repo));
  const mined = readdirSync(`${values.corpus}/events`).map((file) => JSON.parse(readFileSync(`${values.corpus}/events/${file}`, "utf8")) as MinedRepo);
  // The same events a sample is drawn from.
  const events = mined.filter(({ repo }) => repos.has(repo)).flatMap((repo) => repo.events).filter(fitsTheRule);
  total = events.length;
  const { shown, close } = reader(clonesOf(values.corpus));
  for (let from = 0; from < events.length; from += BATCH) {
    const inputs: Input[] = [];
    for (const event of events.slice(from, from + BATCH)) {
      try {
        inputs.push(await inputOf(event, shown));
      } catch {
        // A version of the file that the clone no longer gives, or that no longer parses.
        unscored.push(event.id);
      }
    }
    await scoreBatch(inputs);
    console.error(`${Math.min(from + BATCH, events.length)} of ${events.length}: ${scored.length} scored, ${unscored.length} unscored, ${stats.requests} requests`);
  }
  close();
} else {
  dir = `${values.corpus}/rounds/draw-${values.round}/${values.half}`;
  interface Place {
    file: string;
    line?: number;
  }
  type Item = Omit<Shown, "before" | "after"> & { id: string; before: Place; after: Place };
  const chunks = readdirSync(dir).filter((name) => /^items-\d+\.json$/.test(name)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  const items = chunks.flatMap((name) => JSON.parse(readFileSync(`${dir}/${name}`, "utf8")) as Item[]);
  total = items.length;
  const version = ({ file, line }: Place) => ({ path: file, source: readFileSync(file, "utf8"), line });
  for (let from = 0; from < items.length; from += BATCH) await scoreBatch(items.slice(from, from + BATCH).map((item) => ({ ...item, before: version(item.before), after: version(item.after) })));
}

mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/scores.json`, `${JSON.stringify({ half: values.half, model: MODEL, rule: rule.id, unscored, scored }, null, 1)}\n`);

const at = (sorted: number[], share: number) => (sorted.length === 0 ? "" : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!.toFixed(2));
console.table(
  ARMS.map((arm) => {
    const sorted = scored.map((entry) => entry.scores[arm]).sort((a, b) => a - b);
    return { arm, median: at(sorted, 0.5), "90th": at(sorted, 0.9), highest: at(sorted, 1), "at 0.3 or more": sorted.filter((p) => p >= 0.3).length, "at 0.5 or more": sorted.filter((p) => p >= 0.5).length, "at 0.8 or more": sorted.filter((p) => p >= 0.8).length };
  }),
);
console.log(`${total} changes, ${scored.length} scored, ${unscored.length} unscored. Requests: ${stats.requests}, answers from the cache: ${stats.cacheHits}, input tokens: ${stats.inputTokens}.`);
console.log(`→ ${dir}/scores.json`);
