// Runs the change score of the history experiment (findings §37) over one repository of your own, and writes
// a report of the changes it says made a comment false, each with the comment beside the lines that changed.
//
//   node scripts/history/run.ts <repository> --mine-only        counts the changes; asks no model
//   varlock run -- node scripts/history/run.ts <repository>     scores them and writes the report
//   node scripts/history/run.ts <repository> --cache-only       writes the report again from answers already given
//
// Options: --out <directory> (default history-runs/<name>), --max-commits <n> (default 6000, the newest).
//
// Scoring sends each changed function, before and after, and its comment to the model service. The report
// and the scores quote the repository's code, so they are written to a gitignored path.
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { AnswerCache } from "../../src/engine/cache.ts";
import { createAsk, MODEL, type Ask } from "../../src/engine/client.ts";
import { paced } from "../corpus/paced.ts";
import { REPORT_FROM } from "./arms.ts";
import { mineProject, scoreProject } from "./project.ts";
import { reportOf } from "./report.ts";

const USAGE = "Usage: node scripts/history/run.ts <repository> [--mine-only | --cache-only] [--out <directory>] [--max-commits <n>]";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    "max-commits": { type: "string", default: "6000" },
    "mine-only": { type: "boolean", default: false },
    "cache-only": { type: "boolean", default: false },
  },
});

/** Ends the run with a message and no stack: these are mistakes in how the command was called. */
function refuse(message: string): never {
  console.error(message);
  process.exit(1);
}

const [repository] = positionals;
if (repository === undefined || positionals.length > 1) refuse(USAGE);
const maxCommits = Number(values["max-commits"]);
if (!Number.isInteger(maxCommits) || maxCommits < 1) refuse(`--max-commits takes a positive whole number, not ${values["max-commits"]}.`);

const count = (n: number) => n.toLocaleString("en-US");
const some = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;

const project = await mineProject(repository, maxCommits).catch((error: Error) => refuse(error.message));
const { name, history, mined, events, tooLong } = project;
console.log(`${name}: read ${history.truncated ? "the newest " : ""}${some(mined.counts.commits, "commit", "commits")}, up to ${history.head.slice(0, 12)}.`);
console.log(`${some(mined.events.length, "change", "changes")} to a documented function left the function's comment alone.${tooLong > 0 ? ` ${some(tooLong, "is", "are")} left out because the function is longer than the rule reads.` : ""}`);
// The rule on each side of the change, and two questions about the change. The service is paced at 1,000 requests a minute.
const questions = events.length * 4;
console.log(`Scoring sends each of the ${count(events.length)}, before and after, with its comment to the model service: up to ${some(questions, "question", "questions")}, about ${some(Math.max(1, Math.ceil(questions / 1000)), "minute", "minutes")}. An answer already in the cache is not asked for again.`);
if (values["mine-only"]) process.exit(0);

const cacheOnly = values["cache-only"];
const ask: Ask = cacheOnly ? async () => Promise.reject(new Error("cache-only")) : paced(createAsk());
const run = await scoreProject(project, { cache: new AnswerCache(".semantic-lint-cache"), ask, cacheOnly }, (done, of) => console.error(`${count(done)} of ${count(of)} scored`));

const out = values.out ?? `history-runs/${name}`;
mkdirSync(out, { recursive: true });
writeFileSync(`${out}/report.md`, reportOf(run.summary, run.reported));
writeFileSync(`${out}/scores.json`, `${JSON.stringify({ repository: name, head: history.head, model: MODEL, cut: REPORT_FROM.combined, counts: mined.counts, unscored: run.unscored, scored: run.scored }, null, 1)}\n`);

console.log(`${count(run.scored.length)} scored, ${count(run.unscored.length)} unscored, ${count(run.reported.length)} reported. Requests: ${count(run.stats.requests)}, answers from the cache: ${count(run.stats.cacheHits)}, input tokens: ${count(run.stats.inputTokens)}.`);
console.log(`→ ${out}/report.md`);
