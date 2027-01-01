import assert from "node:assert/strict";
import { test } from "node:test";
import { refIn } from "../src/engine/batch.ts";
import { limits } from "../src/rules/limits.ts";
import { ARMS, combinedOf, DRAW_FROM, loudIn, onLine, REPORT_FROM, reportedBy, scoresOf, views, type Change, type ViewName } from "../scripts/history/arms.ts";

const change: Change = {
  name: "connect",
  documentation: "Connects to the server. The default timeout is 5000.",
  parameters: "(options)",
  bodyBefore: "{ return open(options.timeout ?? 5000); }",
  bodyAfter: "{ return open(options.timeout ?? 30000); }",
  change: "-{ return open(options.timeout ?? 5000); }\n+{ return open(options.timeout ?? 30000); }",
};

/** The fields of the candidate that a question's instructions name in backticks. */
const named = (instructions: unknown) => [...String(instructions).matchAll(/`candidate\.(\w+)`/g)].map((match) => match[1]!);

for (const view of Object.keys(views) as ViewName[]) {
  test(`the ${view} question names only fields it is sent, and every field it is sent`, () => {
    for (const each of [change, { ...change, parameters: "" }]) {
      const data = views[view].data(each);
      const question = views[view].question(refIn("candidate."), data);
      assert.deepEqual(new Set(named(question.instructions)), new Set(Object.keys(data)));
    }
  });
}

test("a function that takes nothing is sent without a parameter list", () => {
  assert.equal("parameters" in views.bodies.data({ ...change, parameters: "" }), false);
  assert.equal(views.bodies.data(change).parameters, "(options)");
});

test("the two views show the same change: both bodies, or the lines that differ and the body after", () => {
  assert.deepEqual(Object.keys(views.bodies.data(change)), ["documentation", "name", "parameters", "body_before", "body_after"]);
  assert.deepEqual(Object.keys(views.lines.data(change)), ["documentation", "name", "parameters", "changed_lines", "body_after"]);
  assert.equal(views.lines.data(change).changed_lines, change.change);
});

test("a body is cut where the snapshot rule cuts it", () => {
  const long = `{ ${"a();".repeat(limits.codeChars)} }`;
  const sent = views.bodies.data({ ...change, bodyAfter: long }).body_after as string;
  assert.equal(sent.startsWith(long.slice(0, limits.codeChars)), true);
  assert.equal(sent.length < long.length, true);
});

test("each arm's score: the rule after the change, its rise, and each change answer kept by how far the comment is a description", () => {
  const before = { p: 0.1, contradicted: 0.2, describes: 0.5 };
  const after = { p: 0.6, contradicted: 0.75, describes: 0.8 };
  const scores = scoresOf(before, after, { bodies: 0.5, lines: 1 });
  assert.equal(scores.snapshot, 0.6);
  assert.equal(scores.rise, 0.5);
  assert.equal(scores.bodies, 0.4);
  assert.equal(scores.lines, 0.8);
});

test("the rise is negative when the rule was surer of a contradiction before the change", () => {
  const scores = scoresOf({ p: 0.75, contradicted: 0.75, describes: 1 }, { p: 0.25, contradicted: 0.25, describes: 1 }, { bodies: 0, lines: 0 });
  assert.equal(scores.rise, -0.5);
});

test("the combined score is the mean of the two change answers and twice the rise, the rise kept between 0 and 1", () => {
  assert.equal(combinedOf({ snapshot: 0.9, rise: 0.25, bodies: 0.5, lines: 1 }), 2 / 3);
  // A rise of 0.5 or more counts in full, and a fall counts as no rise: neither may outweigh the two answers.
  assert.equal(combinedOf({ snapshot: 1, rise: 0.9, bodies: 0, lines: 0 }), 1 / 3);
  assert.equal(combinedOf({ snapshot: 0, rise: -0.5, bodies: 0.75, lines: 0.75 }), 0.5);
});

test("every arm reports from at or above the line its changes were drawn from, so each report had a chance of being labelled", () => {
  for (const arm of ARMS) assert.equal(REPORT_FROM[arm] >= DRAW_FROM[arm], true, arm);
  // The combined arm has no line of its own in the draw. No change that every drawn arm is quiet about can reach its cut.
  const steps = Array.from({ length: 21 }, (_, at) => at / 20);
  for (const rise of [-1, ...steps]) for (const bodies of steps) for (const lines of steps) {
    const scores = { snapshot: 0, rise, bodies, lines };
    if (combinedOf(scores) >= REPORT_FROM.combined) assert.notDeepEqual(loudIn(scores), [], JSON.stringify(scores));
  }
});

test("a change is reported by the arms that score it at or above their cut", () => {
  assert.deepEqual(reportedBy({ snapshot: 0.8, rise: 0.29, bodies: 0.8, lines: 0.2 }), ["snapshot", "bodies"]);
  assert.deepEqual(reportedBy({ snapshot: 0.2, rise: 0.3, bodies: 0.7, lines: 0.7 }), ["rise", "combined"]);
});

test("of two candidates alike in name, body and documentation, the one on the recorded line is taken", () => {
  const at = (line: number, first?: number) => ({ candidate: { loc: { line, col: 1, ...(first !== undefined && { lines: { first, last: line + 9 } }) } } });
  const [inFirstClass, inSecondClass] = [at(10), at(40)];
  assert.equal(onLine([inFirstClass, inSecondClass], 40), inSecondClass);
  assert.equal(onLine([inFirstClass, inSecondClass], 10), inFirstClass);
  // A candidate's words start where its documentation does, which is above the line it is reported at.
  const documented = at(44, 40);
  assert.equal(onLine([inFirstClass, documented], 40), documented);
  // No line to go by, or no candidate on it: the first, as before the line was compared. The classifier
  // rarely has a candidate for a change with no line, because it asks only about functions on a recorded one.
  assert.equal(onLine([inFirstClass, inSecondClass], undefined), inFirstClass);
  assert.equal(onLine([inFirstClass, inSecondClass], 99), inFirstClass);
  assert.equal(onLine([], 10), undefined);
});
