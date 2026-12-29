import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { random } from "../scripts/corpus/github.ts";
import { isDrift, isLabel, isLabelledRound, labelledBefore, readLabels, type Label } from "../scripts/history/labels.ts";
import { auc, byRepository, decide, interval, share, upperBound, type Row } from "../scripts/history/scoring.ts";

const label = (before: Label["before"], after: Label["after"], worth: Label["worth"]): Label => ({ id: "d1", before, after, worth, note: "" });

test("drift is documentation that was true, is now false, and is worth raising", () => {
  assert.equal(isDrift(label("yes", "no", "yes")), true);
  assert.equal(isDrift(label("no", "no", "yes")), false);
  assert.equal(isDrift(label("yes", "no", "no")), false);
  assert.equal(isDrift(label("unsure", "no", "yes")), false);
  assert.equal(isDrift(label("yes", "yes", "no")), false);
});

test("a label with a value outside the brief is refused", () => {
  assert.equal(isLabel(label("yes", "no", "yes")), true);
  assert.equal(isLabel({ ...label("yes", "no", "yes"), after: "maybe" }), false);
  assert.equal(isLabel({ ...label("yes", "no", "yes"), worth: "unsure" }), false);
  assert.equal(isLabel({ before: "yes", after: "no", worth: "yes" }), false);
  assert.equal(isLabel(null), false);
});

const row = (weight: number, score: number, drift: Row["drift"]): Row => ({ weight, drift, falseAfter: drift === 2, scores: { snapshot: 0, rise: 0, bodies: 0, lines: 0, combined: score } });

test("a share counts each change as the changes it stands for", () => {
  const rows = [row(3, 0.9, 2), row(1, 0.9, 0), row(4, 0.1, 2)];
  const reported = (each: Row) => each.scores.combined >= 0.5;
  // Of the 4 changes reported, 3 are drift. Of the 7 drift changes, 3 are reported.
  assert.equal(share(rows, (each) => each.drift === 2, reported), 3 / 4);
  assert.equal(share(rows, reported, (each) => each.drift === 2), 3 / 7);
  assert.equal(Number.isNaN(share(rows, reported, () => false)), true);
});

test("the AUC is the chance that a drift change scores above one that is not, a tie counting half and one labeller's drift left out", () => {
  const score = (each: Row) => each.scores.combined;
  assert.equal(auc([row(1, 0.9, 2), row(1, 0.1, 0)], score), 1);
  assert.equal(auc([row(1, 0.1, 2), row(1, 0.9, 0)], score), 0);
  assert.equal(auc([row(1, 0.5, 2), row(1, 0.5, 0)], score), 0.5);
  // The drift change beats the heavy one and loses to the light one: (1 × 3) of (1 × 3 + 1 × 1).
  assert.equal(auc([row(1, 0.5, 2), row(3, 0.1, 0), row(1, 0.9, 0)], score), 0.75);
  assert.equal(auc([row(1, 0.9, 2), row(1, 0.1, 0), row(5, 0.95, 1)], score), 1);
});

test("the highest rate that finding so few in a sample still allows", () => {
  // None in 60: 1 − 0.025^(1/60).
  assert.equal(Math.abs(upperBound(0, 60) - (1 - 0.025 ** (1 / 60))) < 1e-6, true);
  assert.equal(Math.abs(upperBound(1, 185) - 0.0297) < 0.0005, true);
  assert.equal(upperBound(5, 5), 1);
  // What summing the terms outside the log domain gave, while they still fitted in a float.
  assert.equal(Math.abs(upperBound(3, 20) - 0.37892682654531396) < 1e-12, true);
});

test("the highest rate holds for a large sample, where the first term is too small for a float", () => {
  const bound = upperBound(1000, 2000);
  assert.equal(bound > 0.52 && bound < 0.53, true);
});

test("an interval comes from drawing the labelled changes again, and the same seed gives the same interval", () => {
  const rows = [...Array.from({ length: 30 }, () => row(2, 0.9, 2)), ...Array.from({ length: 30 }, () => row(2, 0.9, 0))];
  const right = (sample: Row[]) => share(sample, (each) => each.drift === 2, () => true);
  const [low, high] = interval(rows, right, random(1));
  assert.equal(low < 0.5 && high > 0.5, true);
  assert.equal(low > 0.3 && high < 0.7, true);
  assert.deepEqual(interval(rows, right, random(1)), [low, high]);
});

test("the decision rule: build, stop, or try a second reader", () => {
  const arm = { right: 0.57, found: 0.57, auc: 0.84 };
  assert.equal(decide(arm, 0.51), "build");
  assert.equal(decide({ ...arm, right: 0.5, found: 0.5, auc: 0.61 }, 0.51), "build");
  // Half its reports right and half the drift found is what the rule asks to build, whatever the AUC line says.
  assert.equal(decide({ ...arm, auc: 0.7 }, 0.51), "build");
  assert.equal(decide({ ...arm, right: 0.49 }, 0.51), "second reader");
  assert.equal(decide({ ...arm, found: 0.49 }, 0.51), "second reader");
  assert.equal(decide({ ...arm, auc: 0.8 }, 0.75), "second reader");
  assert.equal(decide({ ...arm, right: 0.4, auc: 0.74 }, 0.51), "stop");
  assert.equal(decide({ ...arm, auc: 0.8 }, 0.8), "stop");
  assert.equal(decide({ ...arm, auc: 0.8 }, 0.85), "stop");
});

// The weight tells the rows apart.
const from = (repo: string, weight: number) => ({ ...row(weight, 0.9, 2), repo });
const samplesOf = (rows: ReturnType<typeof from>[]) => byRepository(rows).map(({ sample, rows: mine }) => [sample, mine.map((each) => each.weight)]);

test("the samples by repository leave out the largest, keep it alone, and leave out the two largest", () => {
  assert.deepEqual(samplesOf([from("a", 1), from("b", 2), from("c", 3), from("b", 4), from("c", 5), from("c", 6)]), [
    ["all loud changes", [1, 2, 3, 4, 5, 6]],
    ["without the largest repository", [1, 2, 4]],
    ["the largest repository alone", [3, 5, 6]],
    ["without the two largest repositories", [1]],
  ]);
});

test("of two repositories with as many changes, the one met first is the larger", () => {
  assert.deepEqual(samplesOf([from("c", 1), from("b", 2), from("a", 3), from("a", 4), from("b", 5)]), [
    ["all loud changes", [1, 2, 3, 4, 5]],
    ["without the largest repository", [1, 3, 4]],
    ["the largest repository alone", [2, 5]],
    ["without the two largest repositories", [1]],
  ]);
});

test("a sample with no repository to hold is returned empty", () => {
  assert.deepEqual(samplesOf([from("a", 1), from("a", 2)]), [
    ["all loud changes", [1, 2]],
    ["without the largest repository", []],
    ["the largest repository alone", [1, 2]],
    ["without the two largest repositories", []],
  ]);
  assert.deepEqual(samplesOf([]).map(([, weights]) => weights), [[], [], [], []]);
});

test("labels are read per labeller, and an event counts as labelled before only when every labeller has it", () => {
  const rounds = mkdtempSync(join(tmpdir(), "history-score-"));
  const sample = (round: string, ids: string[]) => {
    mkdirSync(join(rounds, `draw-${round}`, "held-out"), { recursive: true });
    writeFileSync(join(rounds, `draw-${round}`, "held-out", "sample.json"), JSON.stringify({ sample: ids.map((id) => ({ id, event: { id: `event-${id}` } })) }));
  };
  const labels = (round: string, file: string, ids: string[]) => writeFileSync(join(rounds, `draw-${round}`, "held-out", file), JSON.stringify(ids.map((id) => ({ ...label("yes", "yes", "no"), id }))));

  // Round 1 was drawn and never labelled. Round 2 has two labellers, one of whom has not reached h2-3.
  sample("1", ["h1", "h2"]);
  sample("2", ["h2-1", "h2-2", "h2-3"]);
  labels("2", "labels-opus-0.json", ["h2-1", "h2-2"]);
  labels("2", "labels-opus-1.json", ["h2-3"]);
  labels("2", "labels-fable-0.json", ["h2-1", "h2-2"]);

  const read = readLabels(join(rounds, "draw-2", "held-out"));
  assert.deepEqual([...read.keys()].sort(), ["fable", "opus"]);
  assert.equal(read.get("opus")!.size, 3);
  assert.equal(readLabels(join(rounds, "draw-1", "held-out")).size, 0);
  assert.deepEqual([...labelledBefore(rounds, "held-out")], [
    ["event-h2-1", { round: "2", id: "h2-1" }],
    ["event-h2-2", { round: "2", id: "h2-2" }],
  ]);

  writeFileSync(join(rounds, "draw-2", "held-out", "labels-fable-1.json"), JSON.stringify([{ id: "h2-3", before: "yes", after: "perhaps", worth: "no" }]));
  assert.throws(() => readLabels(join(rounds, "draw-2", "held-out")), /labels-fable-1\.json/);
});

test("a round is labelled when it has labels of its own, or every change in it was labelled in an earlier round", () => {
  const fresh = {};
  const carried = { labelledAs: { round: "1", id: "h1" } };
  assert.equal(isLabelledRound(2, [fresh, carried]), true);
  // One labeller is enough to count the round, so the scorer can then say that it needs two.
  assert.equal(isLabelledRound(1, [fresh]), true);
  assert.equal(isLabelledRound(0, [carried, carried]), true);
  assert.equal(isLabelledRound(0, [fresh, carried]), false);
  assert.equal(isLabelledRound(0, []), false);
});
