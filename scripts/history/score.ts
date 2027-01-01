// The experiment's fourth step: sets the labels of one half beside its scores, and applies the decision rule
// to the frozen arm. It needs every event of the half scored (`classify.ts --all`), a round drawn by score
// (`draw-loud.ts`) and two labellers' labels beside it.
//
//   node scripts/history/score.ts [--corpus corpus-history] [--half development] [--round <drawn by score>] [--by-repository]
//
// --by-repository adds the frozen arm's numbers with and without the repositories that hold the most loud
// changes. It is not part of the decision rule.
//
// What is measured, and on what:
//
//   right  the share of an arm's reports that both labellers call drift
//   found  the share of the drift that the arm reports
//   AUC    the chance that the arm scores a drift change above one that is not
//
// All three are worked out on the round's loud changes: a sample, drawn by lot, of every change that at
// least one arm scores at or above its line in DRAW_FROM, each counted as the changes it stands for. Every
// report of every arm is among them, so "right" is an estimate for the whole half.
//
// "found" is not. It leaves out drift in the changes no arm is loud about, which the quiet slice samples.
// Drift there is rare enough that a slice of a size two labellers can read finds one case or none, and one
// case would stand for more than a hundred. So the slice is reported as a limit on what the arms miss, and
// the rule is applied to the drift among loud changes, where the estimate is steady enough to act on.
//
// It prints counts and shares and nothing an event says.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { random } from "../corpus/github.ts";
import { DRAW_FROM, FROZEN_ARM, REPORT_FROM, SCORED_ARMS, withCombined, type Scores, type ScoredArm } from "./arms.ts";
import { isDrift, isLabelledRound, readLabels, roundsOf, type Label } from "./labels.ts";
import { auc, byRepository, decide, interval, RULE, share, upperBound, type ArmResult, type Row } from "./scoring.ts";

const { values } = parseArgs({
  options: { corpus: { type: "string", default: "corpus-history" }, half: { type: "string", default: "development" }, round: { type: "string" }, "by-repository": { type: "boolean", default: false } },
});
if (values.half !== "development" && values.half !== "held-out") throw new Error("--half takes development or held-out.");
const rounds = `${values.corpus}/rounds`;

interface Entry {
  id: string;
  event: { id: string; repo: string };
  set: string;
  weight: number;
  labelledAs?: { round: string; id: string };
}
interface Sample {
  drawFrom?: Record<string, number>;
  population: { loud?: number; quiet?: number };
  sample: Entry[];
}
type Labelled = Row & { round: string; set: string; event: string; repo: string; labels: [Label, Label] };

const { scored } = JSON.parse(readFileSync(`${rounds}/population/${values.half}/scores.json`, "utf8")) as { scored: { id: string; scores: Scores }[] };
const scoresOf = new Map(scored.map((entry) => [entry.id, withCombined(entry.scores)]));

const drawn = roundsOf(rounds, values.half).map(({ round, dir }) => ({ round, labels: [...readLabels(dir).values()], ...(JSON.parse(readFileSync(`${dir}/sample.json`, "utf8")) as Sample) }));
const labelled = drawn.filter(({ labels, sample }) => isLabelledRound(labels.length, sample));
// A round with no labels of its own takes every answer from earlier rounds, so there is no pair to check.
for (const { round, labels } of labelled) if (labels.length !== 0 && labels.length !== 2) throw new Error(`Round ${round} has ${labels.length} labeller(s). The scoring is for two.`);
const labelsOf = new Map(labelled.map(({ round, labels }) => [round, labels]));

const lacking: string[] = [];
const rows = labelled.flatMap(({ round, sample }) =>
  sample.flatMap((entry): Labelled[] => {
    const at = entry.labelledAs ?? { round, id: entry.id };
    const [first, second] = (labelsOf.get(at.round) ?? []).map((labels) => labels.get(at.id));
    const scores = scoresOf.get(entry.event.id);
    if (first === undefined || second === undefined || scores === undefined) {
      lacking.push(`${round}: ${entry.id}`);
      return [];
    }
    const drift = (Number(isDrift(first)) + Number(isDrift(second))) as Row["drift"];
    return [{ round, set: entry.set, event: entry.event.id, repo: entry.event.repo, weight: entry.weight, scores, drift, falseAfter: first.after === "no" && second.after === "no", labels: [first, second] }];
  }),
);
// A sample scored with some of it left out is a different sample, and its weights no longer hold.
if (lacking.length > 0) throw new Error(`${lacking.length} sampled change(s) lack a label from both labellers, or a score. The first: ${lacking.slice(0, 5).join(", ")}.`);

const byScore = labelled.filter(({ drawFrom }) => drawFrom !== undefined);
const round = values.round ?? (byScore.length === 1 ? byScore[0]!.round : undefined);
const draw = byScore.find((each) => each.round === round);
if (draw === undefined) throw new Error(`Name a labelled round that was drawn by score, with --round. There ${byScore.length === 1 ? "is" : "are"} ${byScore.length}: ${byScore.map((each) => each.round).join(", ") || "none"}.`);
// The cuts in REPORT_FROM are safe only above the lines the round was drawn from.
if (JSON.stringify(draw.drawFrom) !== JSON.stringify(DRAW_FROM)) throw new Error(`Round ${round} was drawn from other lines than DRAW_FROM now holds, so its loud changes are not the ones these cuts assume.`);

const two = (value: number) => (Number.isNaN(value) ? "" : value.toFixed(2));
const count = <T>(items: T[], is: (item: T) => boolean) => items.filter(is).length;

console.log(`Half: ${values.half}. Labelled rounds: ${labelled.map((each) => each.round).join(", ")}.${drawn.length > labelled.length ? ` Drawn and not labelled, so left out: ${drawn.filter((each) => !labelled.includes(each)).map((each) => each.round).join(", ")}.` : ""}`);
console.table(
  [...Map.groupBy(rows, (row) => `${row.round} ${row.set}`)].map(([set, mine]) => ({
    "round and set": set,
    labelled: mine.length,
    "drift, both labellers": count(mine, (row) => row.drift === 2),
    "drift, one labeller": count(mine, (row) => row.drift === 1),
    "false after, both": count(mine, (row) => row.falseAfter),
    "false before and after, both": count(mine, (row) => row.labels.every((label) => label.before === "no" && label.after === "no")),
  })),
);

const inRound = rows.filter((row) => row.round === round);
const loud = inRound.filter((row) => row.set === "loud");
const quiet = inRound.filter((row) => row.set === "quiet");
const isDriftRow = (row: Row) => row.drift === 2;
const reports = (arm: ScoredArm) => (row: Row) => row.scores[arm] >= REPORT_FROM[arm];
const resultOf = (sample: Row[], arm: ScoredArm): ArmResult => ({ right: share(sample, isDriftRow, reports(arm)), found: share(sample, reports(arm), isDriftRow), auc: auc(sample, (row) => row.scores[arm]) });

console.log(`\nRound ${round}: ${loud.length} loud changes labelled, standing for ${draw.population.loud} in the half. ${count(loud, isDriftRow)} are drift by both labellers.`);
const results = new Map(SCORED_ARMS.map((arm) => [arm, resultOf(loud, arm)]));
console.table(
  SCORED_ARMS.map((arm) => ({
    arm,
    "reports from": REPORT_FROM[arm],
    "changes it reports": count([...scoresOf.values()], (scores) => scores[arm] >= REPORT_FROM[arm]),
    "of them labelled": count(loud, reports(arm)),
    right: two(results.get(arm)!.right),
    "right, either labeller": two(share(loud, (row) => row.drift >= 1, reports(arm))),
    "false after": two(share(loud, (row) => row.falseAfter, reports(arm))),
    found: two(results.get(arm)!.found),
    AUC: two(results.get(arm)!.auc),
  })),
);

const frozen = results.get(FROZEN_ARM)!;
const snapshot = results.get("snapshot")!;
const next = random(1);
const between = (statistic: (sample: Row[]) => number) => interval(loud, statistic, next).map(two).join(" to ");
console.log(`\nThe frozen arm, ${FROZEN_ARM} at ${REPORT_FROM[FROZEN_ARM]}, against the decision rule. The range is where nine in ten redraws of the labelled changes fall.`);
console.table([
  { measure: "right", value: two(frozen.right), range: between((sample) => resultOf(sample, FROZEN_ARM).right), "to build": `at least ${RULE.right}` },
  { measure: "found, of the drift in loud changes", value: two(frozen.found), range: between((sample) => resultOf(sample, FROZEN_ARM).found), "to build": `at least ${RULE.found}` },
  { measure: "AUC", value: two(frozen.auc), range: between((sample) => resultOf(sample, FROZEN_ARM).auc), "to build": `snapshot's ${two(snapshot.auc)} and ${RULE.aucOverSnapshot} more; under ${RULE.aucAtLeast} stops` },
]);

const quietDrift = count(quiet, isDriftRow);
const ceiling = upperBound(quietDrift, quiet.length);
console.log(
  `\nThe quiet slice: ${quiet.length} of ${draw.population.quiet} changes no arm is loud about, ${quietDrift} of them drift by both labellers. ` +
    (quiet.length > 0 ? `That allows a rate of up to ${(ceiling * 100).toFixed(1)}%, or up to ${Math.round(ceiling * (draw.population.quiet ?? 0))} drift changes that no arm reports. ` : "") +
    `Counting the slice in, the frozen arm finds ${two(share([...loud, ...quiet], reports(FROZEN_ARM), isDriftRow))} of the drift.`,
);

// A change drawn in two rounds is one change.
const once = [...new Map(rows.map((row) => [row.event, row])).values()];
const pooled = once.filter(isDriftRow);
console.log(`Every labelled round together: ${once.length} changes, ${pooled.length} drift by both labellers, in ${new Set(pooled.map((row) => row.repo)).size} repositories. The frozen arm reports ${count(pooled, reports(FROZEN_ARM))} of them.`);

const outcome = decide(frozen, snapshot.auc);
console.log(`\nUnder the decision rule: ${outcome}.${values.half === "development" ? " The arm and its cut were chosen on these labels, so this is what the held-out half has to repeat, not the test." : ""}`);

if (values["by-repository"]) {
  console.log(`\nHow much of the frozen arm's result rests on one repository: its numbers on the round's loud changes, with and without the repositories that hold the most of them. Not part of the decision rule.`);
  console.log(`The loud changes come from ${new Set(loud.map((row) => row.repo)).size} repositories.`);
  console.table(
    byRepository(loud).map(({ sample, rows: mine }) => {
      const result = resultOf(mine, FROZEN_ARM);
      return {
        sample,
        labelled: mine.length,
        reports: count(mine, reports(FROZEN_ARM)),
        "drift, both labellers": count(mine, isDriftRow),
        right: two(result.right),
        found: two(result.found),
        AUC: two(result.auc),
        "snapshot AUC": two(auc(mine, (row) => row.scores.snapshot)),
      };
    }),
  );
}
