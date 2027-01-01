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
import type { NoulResponse } from "@typesafe-ai/sdk";
import { refIn } from "../../src/engine/batch.ts";
import { AnswerCache } from "../../src/engine/cache.ts";
import type { LineRanges } from "../../src/engine/changed.ts";
import { createAsk, MODEL, type Ask } from "../../src/engine/client.ts";
import { pool, run } from "../../src/engine/run.ts";
import type { Classification } from "../../src/engine/types.ts";
import rule from "../../src/rules/code/doc-matches-function-next.ts";
import { clip } from "../../src/rules/code/shared.ts";
import { paced } from "../corpus/paced.ts";
import { ARMS, onLine, scoresOf, views, type Change, type Scores, type Side, type ViewName } from "./arms.ts";
import type { MinedRepo } from "./events.ts";
import { fitsTheRule, reader, type Shown, type Version } from "./shown.ts";

const { values } = parseArgs({
  options: {
    corpus: { type: "string", default: "corpus-history" },
    round: { type: "string", default: "1" },
    half: { type: "string", default: "development" },
    all: { type: "boolean", default: false },
    "cache-only": { type: "boolean", default: false },
  },
});

/**
 * One change to score. Each version's `path` is only a name for the engine, ending in the file's extension.
 * Two changes may share a version, when one step changed two functions of a file: it is then parsed once.
 */
interface Input extends Shown {
  id: string;
}

const cacheOnly = values["cache-only"];
const cache = new AnswerCache(".semantic-lint-cache");
const ask: Ask = cacheOnly ? async () => Promise.reject(new Error("cache-only")) : paced(createAsk());
const CONCURRENCY = 16;
// Changes held in memory at once, each with two whole files.
const BATCH = 64;

const stats = { requests: 0, cacheHits: 0, inputTokens: 0 };

function toSide(j: Classification): Side {
  const { contradicted, kind } = j.answers;
  if (contradicted?.type !== "noul" || kind?.type !== "choice") throw new Error(`${rule.id} no longer answers "contradicted" with a Noul and "kind" with a Choice.`);
  return { p: j.p, contradicted: contradicted.noul, describes: kind.probabilities.describes! };
}

/** One view's answer about one change: from the cache, or asked. Absent only when the cache is all there is. */
// Two changes can be one change: a file kept in two packages, or a merge made twice. Asked at the same moment,
// each got an answer of its own and the cache kept one of them, so a replay from the cache did not give the
// scores of the run that filled it. They share one request, as two candidates alike do in the engine.
const inFlight = new Map<string, Promise<number>>();

async function madeFalse(view: ViewName, change: Change): Promise<number | undefined> {
  const data = views[view].data(change);
  // The state a lint run sends for one candidate, so that the question names its fields the same way.
  const state = { candidate: data };
  const question = views[view].question(refIn("candidate."), data);
  const key = AnswerCache.key(MODEL, state, question);
  const hit = cache.get(key) as NoulResponse | undefined;
  if (hit !== undefined) return (stats.cacheHits++, hit.noul);
  if (cacheOnly) return undefined;
  const asked = async (): Promise<number> => {
    try {
      const result = await ask(state, { q0: question });
      stats.requests++;
      stats.inputTokens += result.usage.input_tokens ?? 0;
      const answer = result.answers.q0 as NoulResponse;
      cache.set(key, answer);
      return answer.noul;
    } finally {
      inFlight.delete(key);
    }
  };
  const pending = inFlight.get(key) ?? asked();
  inFlight.set(key, pending);
  return pending;
}

interface Scored {
  id: string;
  before: Side;
  after: Side;
  madeFalse: Record<ViewName, number>;
  scores: Scores;
}

const scored: Scored[] = [];
const unscored: string[] = [];

async function score(inputs: Input[]): Promise<void> {
  // The snapshot rule, through the engine a lint run uses, on both versions of each file. `changed` keeps
  // it to the function the change is about: a candidate is classified only when its lines hold the given line.
  const versions = inputs.flatMap((input) => [input.before, input.after]);
  const lines = Map.groupBy(versions, ({ path }) => path);
  const snapshot = await run(
    [...lines].map(([path, [{ source }]]) => ({ path, source })),
    {
      rules: [rule],
      ask,
      cacheOnly,
      isolation: "candidate",
      cache,
      concurrency: CONCURRENCY,
      changed: new Map([...lines].map(([path, sharing]): [string, LineRanges] => [path, sharing.flatMap(({ line }): LineRanges => (line === undefined ? [] : [[line, line]]))])),
    },
  );
  stats.requests += snapshot.stats.requests;
  stats.cacheHits += snapshot.stats.cacheHits;
  stats.inputTokens += snapshot.stats.inputTokens;
  const classified = Map.groupBy(snapshot.classifications, (j) => j.file);
  const words = (text: unknown) => String(text).replace(/\s+/g, " ").trim();
  /**
   * The rule's classification of the function in one version of its file. Other functions can be classified
   * with it: one that encloses it, or one changed in the same step. A layout-only difference in the
   * documentation between the two versions is not a change to it, so the words are compared without layout.
   * Where two functions of the file match all three, the line says which one the change is about.
   */
  const sideOf = (input: Input, version: Version, body: string): Classification | undefined =>
    onLine(
      (classified.get(version.path) ?? []).filter((j) => j.candidate.data.name === input.name && j.candidate.data.body === clip(body) && words(j.candidate.data.documentation) === words(input.documentation)),
      version.line,
    );

  const results = await pool(
    inputs.map((input) => async (): Promise<Scored | undefined> => {
      const [before, after] = [sideOf(input, input.before, input.bodyBefore), sideOf(input, input.after, input.bodyAfter)];
      // A change with an arm missing is left out whole: an arm scored on fewer changes cannot be compared.
      if (!before || !after) return undefined;
      // The parameter list comes from what the rule sent, so that every arm describes the function the same way.
      const parameters = after.candidate.data.parameters;
      const change: Change = { ...input, parameters: typeof parameters === "string" ? parameters : "" };
      const [bodies, lines] = [await madeFalse("bodies", change), await madeFalse("lines", change)];
      if (bodies === undefined || lines === undefined) return undefined;
      const sides = { before: toSide(before), after: toSide(after) };
      return { id: input.id, ...sides, madeFalse: { bodies, lines }, scores: scoresOf(sides.before, sides.after, { bodies, lines }) };
    }),
    CONCURRENCY,
  );
  results.forEach((result, at) => (result ? scored.push(result) : unscored.push(inputs[at]!.id)));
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
  const { shown, close } = reader(values.corpus);
  for (let from = 0; from < events.length; from += BATCH) {
    const inputs: Input[] = [];
    for (const event of events.slice(from, from + BATCH)) {
      try {
        const { before, after, ...words } = await shown(event);
        const named = (commit: string, path: string) => `${event.repo}@${commit}/${path}`;
        inputs.push({ id: event.id, ...words, before: { ...before, path: named(event.parent, before.path) }, after: { ...after, path: named(event.sha, after.path) } });
      } catch {
        // A version of the file that the clone no longer gives, or that no longer parses.
        unscored.push(event.id);
      }
    }
    await score(inputs);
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
  for (let from = 0; from < items.length; from += BATCH) await score(items.slice(from, from + BATCH).map((item) => ({ ...item, before: version(item.before), after: version(item.after) })));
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
