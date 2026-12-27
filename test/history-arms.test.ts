import assert from "node:assert/strict";
import { test } from "node:test";
import { refIn } from "../src/engine/batch.ts";
import { limits } from "../src/rules/limits.ts";
import { scoresOf, views, type Change, type ViewName } from "../scripts/history/arms.ts";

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
