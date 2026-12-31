// What a history run tells the person who asked for it: the changes the frozen score reports, each with the
// comment beside the lines that changed, and where the function stands in the newest commit.
import { combinedOf, REPORT_FROM, type Scores } from "./arms.ts";
import { type Commit, type Event, layoutFree, squash } from "./events.ts";

/**
 * Where a reported change's function stands in the newest commit read. A report is about a change made
 * some time ago, and only the first of these says the comment can still be false as that change left it.
 */
export type Today =
  /** The same words above the same body. */
  | "unchanged"
  /** The same words, above a body that has changed again. */
  | "function changed"
  /** The words were rewritten, which may be the correction. */
  | "comment changed"
  /** No function of the name in the file: deleted, moved, or renamed. */
  | "gone";

/** The path a file has in the newest commit, followed through every rename made after the commit `sha`. */
export function pathToday(commits: Commit[], sha: string, path: string): string {
  let current = path;
  for (const commit of commits.slice(commits.findIndex((each) => each.sha === sha) + 1)) {
    const renamed = commit.renames.find(([before]) => before === current)?.[1] ?? commit.changes.find(({ pathBefore }) => pathBefore === current)?.path;
    if (renamed !== undefined) current = renamed;
  }
  return current;
}

type Unit = Pick<Event, "name" | "container" | "documentation"> & { body: string };

/**
 * Where the event's function stands, given the functions of its file in the newest commit, or nothing when
 * the file is not there. Words and body are compared as the miner compares them, so a reformat is no change.
 */
export function todayOf(event: Pick<Event, "name" | "container" | "documentation" | "bodyAfter">, units: Iterable<Unit> | undefined): Today {
  const named = [...(units ?? [])].filter((unit) => unit.name === event.name && unit.container === event.container);
  if (named.length === 0) return "gone";
  const same = named.find((unit) => squash(unit.documentation) === squash(event.documentation));
  if (same === undefined) return "comment changed";
  return layoutFree(same.body) === layoutFree(event.bodyAfter) ? "unchanged" : "function changed";
}

/** One change the score reports. */
export interface Reported {
  event: Event;
  scores: Scores;
  /** The lines the change took out of the function (`-`) and put in (`+`). */
  change: string;
  today: Today;
  /** The file's path in the newest commit. */
  pathToday: string;
  /** The first line of the commit's message. */
  subject: string;
}

export interface Summary {
  /** What to call the repository. */
  name: string;
  /** The newest commit read. */
  head: string;
  commits: number;
  /** Whether the history is longer than the run was told to read. */
  truncated: boolean;
  /** Changes to a documented function that left its comment alone. */
  changes: number;
  /** Of those, the ones left out because the function is longer than the rule sends. */
  tooLong: number;
  scored: number;
  unscored: number;
}

const TODAY: Record<Today, { short: string; long: string }> = {
  unchanged: { short: "As the change left it", long: "The comment and the function are as the change left them, so if the change made the comment false, it is false now." },
  "function changed": { short: "Function changed again", long: "The comment is the same and the function has changed again since. Read the function as it is now before acting." },
  "comment changed": { short: "Comment rewritten since", long: "The comment has been rewritten since, which may already have corrected it." },
  gone: { short: "No longer there", long: "The file has no function of this name in the newest commit: it was deleted, moved, or renamed." },
};
const ORDER = Object.keys(TODAY) as Today[];

/** What can still be acted on first, and within that the highest score first. */
export const ordered = (reported: Reported[]): Reported[] =>
  [...reported].sort((a, b) => ORDER.indexOf(a.today) - ORDER.indexOf(b.today) || combinedOf(b.scores) - combinedOf(a.scores));

const count = (n: number) => n.toLocaleString("en-US");
const short = (sha: string) => sha.slice(0, 12);
const date = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const longestRun = (text: string) => Math.max(0, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));

/** Text as inline code. What it holds is someone's file name or commit message, and must not be read as Markdown. */
function code(text: string): string {
  const ticks = "`".repeat(longestRun(text) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

/** Text as a code block, fenced with more backticks than any run inside it. */
function fenced(language: string, text: string): string {
  const fence = "`".repeat(Math.max(3, longestRun(text) + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

// A comment reaches the report with its line breaks already made spaces, so a long one is a single line.
const WIDTH = 100;

/** Text with each line broken at a space before it passes `WIDTH`, so that a code block needs no sideways scroll. */
const wrapped = (text: string): string =>
  text
    .split("\n")
    .map((line) => {
      const lines: string[] = [];
      let current = "";
      for (const word of line.split(/ +/)) {
        if (current !== "" && current.length + 1 + word.length > WIDTH) {
          lines.push(current);
          current = word;
        } else current = current === "" ? word : `${current} ${word}`;
      }
      return [...lines, current].join("\n");
    })
    .join("\n");

// A pipe ends a table cell even inside inline code.
const cell = (text: string) => text.replaceAll("|", "\\|");

// The held-out result of findings §37: of 120 reports at this cut, on repositories the score was not set
// on, 66% were right, with a 95% interval of 56% to 76%.
const TRUST = `On repositories this score had never read, 66% of its reports were right (between 56% and 76%), so expect about one report in three to be wrong. A report is a change that scored ${REPORT_FROM.combined} or more. The model returns a probability and no reason, so each report shows the comment beside the lines that changed, for you to read.`;

/** The report of one run, as Markdown. */
export function reportOf(summary: Summary, reported: Reported[]): string {
  const { name, head, commits, truncated, changes, tooLong, scored, unscored } = summary;
  const all = ordered(reported);
  const left = [tooLong > 0 ? `${count(tooLong)} ${tooLong === 1 ? "was" : "were"} left out because the function is longer than the rule reads` : "", unscored > 0 ? `${count(unscored)} could not be scored` : ""].filter(Boolean);
  const out = [
    `# Changes that may have made a comment false: ${name}`,
    "",
    `This run read ${truncated ? "the newest " : ""}${count(commits)} commits of ${code(name)}, up to ${code(short(head))}. It found ${count(changes)} changes to a documented function that left the function's comment alone, scored ${count(scored)} of them, and reports ${all.length === 0 ? "none" : count(all.length)}.${left.length > 0 ? ` ${left.join(", and ").replace(/^./, (first) => first.toUpperCase())}.` : ""}`,
  ];
  if (all.length === 0) return `${out.join("\n")}\n`;

  out.push("", TRUST, "", "| # | Score | Today | Function | File | Changed |", "| --- | --- | --- | --- | --- | --- |");
  all.forEach(({ event, scores, today }, at) => out.push(`| ${at + 1} | ${combinedOf(scores).toFixed(2)} | ${TODAY[today].short} | ${cell(code(event.name))} | ${cell(code(event.path))} | ${date(event.time)} |`));

  all.forEach(({ event, scores, change, today, pathToday: now, subject }, at) => {
    out.push(
      "",
      `## ${at + 1}. ${code(event.name)} in ${code(event.path)}`,
      "",
      `- **Score** ${combinedOf(scores).toFixed(2)}: ${scores.bodies.toFixed(2)} comparing the function before and after, ${scores.lines.toFixed(2)} reading the lines that changed, and the snapshot rule's probability ${scores.rise < 0 ? "fell" : "rose"} by ${Math.abs(scores.rise).toFixed(2)}.`,
      `- **File** ${code(event.path)}${now === event.path ? "" : `, now ${code(now)}`}`,
      `- **Changed** ${date(event.time)}, in ${code(short(event.sha))}: ${code(subject)}`,
      `- **Today** ${TODAY[today].long}`,
      "",
      "The comment:",
      "",
      fenced("text", wrapped(event.documentation)),
      "",
      "What the change did to the function:",
      "",
      fenced("diff", change.replace(/\n+$/, "")),
      "",
      "Your reading:",
      "",
      "- [ ] The change made the comment false",
      "- [ ] It did not",
    );
  });
  return `${out.join("\n")}\n`;
}
