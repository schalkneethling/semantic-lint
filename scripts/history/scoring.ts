// The arithmetic of the experiment's last step, and its decision rule. Pure: `score.ts` reads the files.
import type { ScoredArm } from "./arms.ts";

/** One labelled change. */
export interface Row {
  /** The changes this one stands for in the set it was drawn from. */
  weight: number;
  scores: Record<ScoredArm, number>;
  /** How many of the two labellers call it drift. */
  drift: 0 | 1 | 2;
  /** Both labellers say the documentation is false after the change, whatever it was before. */
  falseAfter: boolean;
}

const weightOf = (rows: Row[]) => rows.reduce((sum, row) => sum + row.weight, 0);

/** The share of the changes `among` stands for that `is` holds of. Not a number when `among` holds of none. */
export const share = (rows: Row[], is: (row: Row) => boolean, among: (row: Row) => boolean): number => {
  const all = rows.filter(among);
  return weightOf(all.filter(is)) / weightOf(all);
};

/**
 * The chance that a change both labellers call drift scores above one that neither does, each counted as
 * the changes it stands for and a tie counted as half. A change only one labeller calls drift is in
 * neither group: the labels do not say which it is.
 */
export function auc(rows: Row[], score: (row: Row) => number): number {
  const drift = rows.filter((row) => row.drift === 2);
  const rest = rows.filter((row) => row.drift === 0);
  let won = 0;
  for (const yes of drift) for (const no of rest) won += yes.weight * no.weight * (score(yes) > score(no) ? 1 : score(yes) === score(no) ? 0.5 : 0);
  return won / (weightOf(drift) * weightOf(rest));
}

/**
 * The highest rate that is still likely to show `found` or fewer in a sample of `n`: the upper end of the
 * exact 95% interval for a proportion. It says how much drift a slice with little or none in it can hide.
 */
export function upperBound(found: number, n: number): number {
  if (found >= n) return 1;
  // The log of the chance of `found` or fewer at rate p, summed term by term. The terms stay logs because
  // the first, (1 - p) ** n, is too small for a float in a large sample, and every later one comes from it.
  const logAtMost = (p: number) => {
    const logOdds = Math.log(p) - Math.log1p(-p);
    let term = n * Math.log1p(-p);
    let sum = term;
    for (let k = 0; k < found; k++) {
      term += Math.log((n - k) / (k + 1)) + logOdds;
      sum = Math.max(sum, term) + Math.log1p(Math.exp(-Math.abs(sum - term)));
    }
    return sum;
  };
  let [low, high] = [0, 1];
  for (let step = 0; step < 60; step++) {
    const middle = (low + high) / 2;
    if (logAtMost(middle) > Math.log(0.025)) low = middle;
    else high = middle;
  }
  return high;
}

/**
 * Where a number would fall nine times in ten had other changes been drawn: the labelled changes are drawn
 * again with replacement, `times` over, and the number worked out on each. It leaves out that two changes
 * of one function are drawn together, so it is a little narrow.
 */
export function interval(rows: Row[], statistic: (sample: Row[]) => number, next: () => number, times = 2000): [number, number] {
  const values: number[] = [];
  for (let time = 0; time < times; time++) {
    const value = statistic(rows.map(() => rows[Math.floor(next() * rows.length)]!));
    if (!Number.isNaN(value)) values.push(value);
  }
  values.sort((a, b) => a - b);
  return [values[Math.floor(values.length * 0.05)] ?? Number.NaN, values[Math.min(values.length - 1, Math.floor(values.length * 0.95))] ?? Number.NaN];
}

/**
 * The changes with and without the repositories that hold the most of them, to see how much of a result
 * rests on one. Of two that hold as many, the one met first counts as the larger. No sample is named after
 * its repository, because nothing printed may say which it is.
 */
export function byRepository<T extends Row & { repo: string }>(rows: T[]): { sample: string; rows: T[] }[] {
  // The sort is stable, so a tie keeps the order the repositories were met in.
  const [largest, second] = [...Map.groupBy(rows, (row) => row.repo)].sort(([, a], [, b]) => b.length - a.length).map(([repo]) => repo);
  return [
    { sample: "all loud changes", rows },
    { sample: "without the largest repository", rows: rows.filter((row) => row.repo !== largest) },
    { sample: "the largest repository alone", rows: rows.filter((row) => row.repo === largest) },
    { sample: "without the two largest repositories", rows: rows.filter((row) => row.repo !== largest && row.repo !== second) },
  ];
}

/** What an arm's reports come to on one sample. */
export interface ArmResult {
  /** The share of its reports that both labellers call drift. */
  right: number;
  /** The share of the drift that it reports. */
  found: number;
  auc: number;
}

/**
 * The decision rule, fixed on 2026-12-23 before any change was scored. Every number is a share between 0
 * and 1, measured on the held-out half.
 */
export const RULE = {
  /** Build if at least this share of the arm's reports are right, */
  right: 0.5,
  /** it reports at least this share of the drift, */
  found: 0.5,
  /** and its AUC is at least this far above the snapshot arm's. */
  aucOverSnapshot: 0.1,
  /** Stop if its AUC is under this, or no higher than the snapshot arm's. */
  aucAtLeast: 0.75,
};

export type Outcome = "build" | "stop" | "second reader";

// Two decimal places are all the samples support, and a subtraction of two of them must not miss the line
// by the last bit of a float.
const reaches = (value: number, line: number) => value >= line - 1e-9;

/**
 * `build`: classify changes in the tool. `stop`: the change says no more than the snapshot. `second reader`:
 * in between, so try another reader of the change on the development half before deciding.
 * The rule names building first, so an arm that meets all three of its lines is built whatever its AUC.
 */
export function decide(arm: ArmResult, snapshotAuc: number): Outcome {
  if (reaches(arm.right, RULE.right) && reaches(arm.found, RULE.found) && reaches(arm.auc - snapshotAuc, RULE.aucOverSnapshot)) return "build";
  if (arm.auc <= snapshotAuc || !reaches(arm.auc, RULE.aucAtLeast)) return "stop";
  return "second reader";
}
