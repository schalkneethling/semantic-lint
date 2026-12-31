// Gives changes one score per arm (see arms.ts), from the cache or by asking. It is kept apart from
// `classify.ts`, which starts work when it is run, so that other commands can import it.
import type { NoulResponse } from "@typesafe-ai/sdk";
import { refIn } from "../../src/engine/batch.ts";
import { AnswerCache } from "../../src/engine/cache.ts";
import type { LineRanges } from "../../src/engine/changed.ts";
import { MODEL, type Ask } from "../../src/engine/client.ts";
import { pool, run } from "../../src/engine/run.ts";
import type { Classification } from "../../src/engine/types.ts";
import rule from "../../src/rules/code/doc-matches-function-next.ts";
import { clip } from "../../src/rules/code/shared.ts";
import { onLine, scoresOf, views, type Change, type Scores, type Side, type ViewName } from "./arms.ts";
import type { Event } from "./events.ts";
import type { Shown, Version } from "./shown.ts";

/**
 * One change to score. Each version's `path` is only a name for the engine, ending in the file's extension.
 * Two changes may share a version, when one step changed two functions of a file: it is then parsed once.
 */
export interface Input extends Shown {
  id: string;
}

/**
 * An event as the scorer takes it, read from its clone by a reader's `shown`. It throws when the clone no
 * longer gives a version of the file, or the version no longer parses.
 */
export async function inputOf(event: Event, shown: (event: Event) => Promise<Shown>): Promise<Input> {
  const { before, after, ...words } = await shown(event);
  const named = (commit: string, path: string) => `${event.repo}@${commit}/${path}`;
  return { id: event.id, ...words, before: { ...before, path: named(event.parent, before.path) }, after: { ...after, path: named(event.sha, after.path) } };
}

export interface Scored {
  id: string;
  before: Side;
  after: Side;
  madeFalse: Record<ViewName, number>;
  scores: Scores;
}

export interface ScorerStats {
  requests: number;
  cacheHits: number;
  inputTokens: number;
}

const CONCURRENCY = 16;

function toSide(j: Classification): Side {
  const { contradicted, kind } = j.answers;
  if (contradicted?.type !== "noul" || kind?.type !== "choice") throw new Error(`${rule.id} no longer answers "contradicted" with a Noul and "kind" with a Choice.`);
  return { p: j.p, contradicted: contradicted.noul, describes: kind.probabilities.describes! };
}

export function scorer(options: { cache: AnswerCache; ask: Ask; cacheOnly: boolean }): {
  /** Scores one batch. `scored` keeps the order of `inputs`; `unscored` holds the ids left out. */
  score(inputs: Input[]): Promise<{ scored: Scored[]; unscored: string[] }>;
  stats: ScorerStats;
} {
  const { cache, ask, cacheOnly } = options;
  const stats: ScorerStats = { requests: 0, cacheHits: 0, inputTokens: 0 };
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
    // An answer taken from a request already on its way is counted as one from the cache, as the engine counts it.
    const sharing = inFlight.get(key);
    if (sharing !== undefined) return (stats.cacheHits++, sharing);
    const pending = asked();
    inFlight.set(key, pending);
    return pending;
  }

  async function score(inputs: Input[]): Promise<{ scored: Scored[]; unscored: string[] }> {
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
    const scored: Scored[] = [];
    const unscored: string[] = [];
    results.forEach((result, at) => (result ? scored.push(result) : unscored.push(inputs[at]!.id)));
    return { scored, unscored };
  }

  return { score, stats };
}
