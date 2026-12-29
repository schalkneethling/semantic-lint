// The labels two independent labellers write beside a drawn sample, as `labeller.md` asks for them.
import { existsSync, readdirSync, readFileSync } from "node:fs";

type Answer = "yes" | "no" | "unsure";

export interface Label {
  id: string;
  /** Was the documentation true of the function before the change? */
  before: Answer;
  /** Is it true of the function after the change? */
  after: Answer;
  /** Would a careful reviewer want the mismatch raised? */
  worth: "yes" | "no";
  note?: string;
}

const ANSWERS: unknown[] = ["yes", "no", "unsure"];

// A labeller is a model writing JSON by hand, so each label is checked and none is taken on trust.
export const isLabel = (value: unknown): value is Label => {
  if (typeof value !== "object" || value === null) return false;
  const { id, before, after, worth } = value as Record<string, unknown>;
  return typeof id === "string" && ANSWERS.includes(before) && ANSWERS.includes(after) && (worth === "yes" || worth === "no");
};

/** Drift: the change made true documentation false, and a reviewer would want that raised. */
export const isDrift = (label: Label): boolean => label.before === "yes" && label.after === "no" && label.worth === "yes";

/**
 * Every label in one round's directory, by labeller and then by item id. The files are
 * `labels-<labeller>-<chunk>.json`, one array each. A directory nobody has labelled gives no labellers.
 */
export function readLabels(dir: string): Map<string, Map<string, Label>> {
  const byLabeller = new Map<string, Map<string, Label>>();
  for (const file of readdirSync(dir).sort()) {
    const labeller = /^labels-(.+)-\d+\.json$/.exec(file)?.[1];
    if (labeller === undefined) continue;
    const labels: unknown = JSON.parse(readFileSync(`${dir}/${file}`, "utf8"));
    if (!Array.isArray(labels) || !labels.every(isLabel)) throw new Error(`${dir}/${file} holds something that is not a label: each needs an id, before and after (yes, no or unsure) and worth (yes or no).`);
    const mine = byLabeller.get(labeller) ?? new Map<string, Label>();
    for (const label of labels) mine.set(label.id, label);
    byLabeller.set(labeller, mine);
  }
  return byLabeller;
}

/** The rounds drawn for one half, oldest first: each round's number and its directory. */
export function roundsOf(rounds: string, half: string): { round: string; dir: string }[] {
  return readdirSync(rounds)
    .flatMap((name) => {
      const round = /^draw-(.+)$/.exec(name)?.[1];
      return round !== undefined && existsSync(`${rounds}/${name}/${half}/sample.json`) ? [{ round, dir: `${rounds}/${name}/${half}` }] : [];
    })
    .sort((a, b) => a.round.localeCompare(b.round, undefined, { numeric: true }));
}

/**
 * Whether a round has been labelled, from the number of labellers with labels beside it and its sample. A
 * change answered in an earlier round is not put to the labellers again, so a round of only such changes
 * holds no labels of its own.
 */
export const isLabelledRound = (labellers: number, sample: { labelledAs?: unknown }[]): boolean =>
  labellers > 0 || (sample.length > 0 && sample.every(({ labelledAs }) => labelledAs !== undefined));

/**
 * The events an earlier round put before the labellers and every labeller answered: where those labels
 * are, by event id. A round that was drawn and not labelled holds none, so its events are drawn afresh.
 */
export function labelledBefore(rounds: string, half: string): Map<string, { round: string; id: string }> {
  const found = new Map<string, { round: string; id: string }>();
  for (const { round, dir } of roundsOf(rounds, half)) {
    const labellers = [...readLabels(dir).values()];
    if (labellers.length < 2) continue;
    const { sample } = JSON.parse(readFileSync(`${dir}/sample.json`, "utf8")) as { sample: { id: string; event: { id: string } }[] };
    for (const { id, event } of sample) if (labellers.every((labels) => labels.has(id))) found.set(event.id, { round, id });
  }
  return found;
}
