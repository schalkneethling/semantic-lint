// The arms of the doc-drift experiment: the ways a change is turned into one number that says how likely
// it made the function's documentation false. No model is asked here; `classify.ts` does that.
//
//   snapshot  the rule `doc-matches-function-next`, unchanged, on the function after the change
//   rise      the same rule on the function before and after: how far its probability went up
//   bodies    one question about the change, shown the body before and the body after
//   lines     the same question, shown the lines that differ and the body after
import { noul, type NoulQuestion } from "@typesafe-ai/sdk";
import type { Candidate, Ref } from "../../src/engine/types.ts";
import { clip } from "../../src/rules/code/shared.ts";

/** One change, as a labeller's item holds it. */
export interface Change {
  name: string;
  documentation: string;
  /** The parameter list after the change, as the rule sends it. Empty when the function takes nothing. */
  parameters: string;
  bodyBefore: string;
  bodyAfter: string;
  /** The lines of the body that differ, as `diff -U3` prints them. */
  change: string;
}

// One condition, phrased so that a high value means yes. What counts as "made false" is in the criteria,
// which are those of the snapshot rule with the change put in: true before, and a different thing after.
const MADE_FALSE = {
  true: {
    definition:
      "The documentation names a subject, an operation, a parameter's meaning, a return value, a default, a condition, or a limit. The code before the change matched it, and the code after the change shows a different one.",
    examples: [
      "it says the default timeout is 5000 and the change makes the default 30000",
      "it says an error is thrown for an empty list and the change returns null for one",
      "it says all items are returned and the change adds a filter",
      "it says the value is cached and the change removes the cache",
    ],
  },
  false: {
    definition: "After the change the code still does what the documentation says, or the code before the change already contradicted the documentation in the same way.",
    not_made_false: [
      "the change renames variables, reorders or restructures the code, adds logging, or changes types only",
      "the change moves behaviour into a function the code calls",
      "the change adds an option, a branch, or a step that the documentation does not mention",
      "the documentation leaves out details, or describes the purpose at a higher level than the code",
      "the documentation was already wrong before the change, and the change did not touch that",
    ],
  },
};

const subject = (ref: Ref, data: Candidate["data"]) =>
  `${ref("documentation")} is the documentation comment of the function ${ref("name")}${"parameters" in data ? `, which takes ${ref("parameters")}` : ""}`;

const shared = (change: Change) => ({ documentation: change.documentation, name: change.name, ...(change.parameters !== "" && { parameters: change.parameters }) });

/** A way of showing a change to the model: what is sent, and the question asked of it. */
export interface View {
  data(change: Change): Candidate["data"];
  question(ref: Ref, data: Candidate["data"]): NoulQuestion;
}

export const views = {
  bodies: {
    data: (change) => ({ ...shared(change), body_before: clip(change.bodyBefore), body_after: clip(change.bodyAfter) }),
    question: (ref, data) =>
      noul(
        `${subject(ref, data)}. ${ref("body_before")} is the function's code before a change and ${ref("body_after")} is its code after the change. The documentation was not changed. Did the change make the documentation false?`,
        MADE_FALSE,
      ),
  },
  // Two long bodies that differ in one token ask the model to find the difference before it can classify it.
  // This view hands the difference over, with the whole body after the change for what the lines leave out.
  lines: {
    data: (change) => ({ ...shared(change), changed_lines: clip(change.change), body_after: clip(change.bodyAfter) }),
    question: (ref, data) =>
      noul(
        `${subject(ref, data)}, and ${ref("body_after")} is the function's code after a change. ${ref("changed_lines")} lists what the change did to the code: a line that starts with "-" was removed, a line that starts with "+" was added, and the other lines are unchanged code around them. The documentation was not changed. Did the change make the documentation false?`,
        MADE_FALSE,
      ),
  },
} as const satisfies Record<string, View>;

export type ViewName = keyof typeof views;

/**
 * Of the candidates that match a function by its name, body and documentation, the one whose words start on
 * `line`. Two functions of one file can match all three, in two classes, and differ in their parameters.
 * The line is a preference and not a condition, so a candidate the rule places a line away is still taken.
 *
 * A change with no recorded line seldom gets this far. The classifier has the rule read only the functions
 * on a recorded line, so that change has a candidate only when another change names a line inside the same
 * function of the same file, and is otherwise left unscored.
 */
export const onLine = <T extends { candidate: Pick<Candidate, "loc"> }>(alike: T[], line: number | undefined): T | undefined =>
  alike.find(({ candidate }) => (candidate.loc.lines?.first ?? candidate.loc.line) === line) ?? alike[0];

/** What the snapshot rule made of the function on one side of the change. */
export interface Side {
  /** The rule's probability that the documentation is contradicted, as a report would carry it. */
  p: number;
  /** Its answer to "does the documentation say something the function contradicts?" */
  contradicted: number;
  /** Its probability that the comment describes the function, rather than giving a reason or a heading. */
  describes: number;
}

export interface Scores {
  snapshot: number;
  rise: number;
  bodies: number;
  lines: number;
}

/**
 * One number per arm, higher when the arm thinks the change made the documentation false.
 * `rise` can be negative: the rule was surer of a contradiction before the change than after it.
 */
export const scoresOf = (before: Side, after: Side, madeFalse: Record<ViewName, number>): Scores => ({
  snapshot: after.p,
  rise: after.p - before.p,
  // The rule keeps as much of its finding as the comment is a description (its soft branch on `kind`). The
  // change questions keep the same share, so that the arms differ in what is asked about the code and nothing else.
  bodies: madeFalse.bodies * after.describes,
  lines: madeFalse.lines * after.describes,
});

export const ARMS = ["snapshot", "rise", "bodies", "lines"] as const satisfies (keyof Scores)[];
export type Arm = (typeof ARMS)[number];

/**
 * The score from which an arm's report is drawn for labelling. `snapshot` has the rule's own threshold for
 * a warning. The other three are set below where the first 276 labelled changes suggested a report would be
 * right (0.3 for `rise`, 0.8 for the two questions), so that the labels can show where the line belongs.
 */
export const DRAW_FROM: Record<Arm, number> = { snapshot: 0.8, rise: 0.2, bodies: 0.5, lines: 0.5 };

/** The arms that score a change at or above the line they are drawn from. */
export const loudIn = (scores: Scores): Arm[] => ARMS.filter((arm) => scores[arm] >= DRAW_FROM[arm]);

/**
 * A fifth arm, made of three of the others and of no new answer: the mean of the two change answers and
 * twice the rise, the rise kept between 0 and 1. The three err on different changes. The rise is high
 * wherever the rule reads the new body as worse, the two answers wherever the change looks large beside the
 * documentation, and a change that all three score high is the likeliest to have made it false.
 *
 * Its form and its cut were chosen on the development half after its labels were read. It is the arm the
 * held-out half tests, once, and it is not to be changed before that.
 */
export const combinedOf = (scores: Scores): number => (scores.bodies + scores.lines + Math.min(1, Math.max(0, 2 * scores.rise))) / 3;

export const SCORED_ARMS = [...ARMS, "combined"] as const;
export type ScoredArm = (typeof SCORED_ARMS)[number];

export const withCombined = (scores: Scores): Record<ScoredArm, number> => ({ ...scores, combined: combinedOf(scores) });

/** The arm the decision rule is applied to. The other four are scored beside it for comparison. */
export const FROZEN_ARM: ScoredArm = "combined";

/**
 * The score from which an arm reports a change. `snapshot` has the rule's own threshold for a warning. The
 * rest were set on the development half, where the labelled reports at or above each were most often right
 * while enough reports were left to count. None is below its line in `DRAW_FROM`, and no change can reach
 * the combined cut with every drawn arm quiet, so every report had a chance of being labelled.
 */
export const REPORT_FROM: Record<ScoredArm, number> = { snapshot: 0.8, rise: 0.3, bodies: 0.8, lines: 0.8, combined: 0.55 };

/** The arms that report a change. */
export const reportedBy = (scores: Scores): ScoredArm[] => {
  const all = withCombined(scores);
  return SCORED_ARMS.filter((arm) => all[arm] >= REPORT_FROM[arm]);
};
