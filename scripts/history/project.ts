// The history experiment's pipeline, run on one repository of your own: mine its changes, score each with
// the frozen arm, and find where each reported function stands in the newest commit.
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { AnswerCache } from "../../src/engine/cache.ts";
import type { Ask } from "../../src/engine/client.ts";
import { combinedOf, REPORT_FROM } from "./arms.ts";
import { type Event, type Mined, mine, unitsOf } from "./events.ts";
import { gitHistory } from "./git-history.ts";
import { pathToday, type Reported, type Summary, todayOf } from "./report.ts";
import { type Input, inputOf, type Scored, scorer, type ScorerStats } from "./scorer.ts";
import { fitsTheRule, reader } from "./shown.ts";

// Changes held in memory at once, each with two whole files.
const BATCH = 64;

const git = (dir: string, args: string[]) => execFileSync("git", ["-C", dir, "-c", "core.quotePath=false", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

export interface Project {
  /** The name of the repository's directory. */
  name: string;
  /** The top of the repository's working tree. */
  dir: string;
  history: ReturnType<typeof gitHistory>;
  mined: Mined;
  /** The mined events a score can be given: those whose function the rule reads whole. */
  events: Event[];
  tooLong: number;
}

/**
 * The changes in the history of the repository that holds `dir`, on the branch it has checked out. It reads
 * commits only, so nothing uncommitted is seen, and it asks no model.
 */
export async function mineProject(dir: string, maxCommits: number): Promise<Project> {
  let top: string;
  try {
    top = git(dir, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    throw new Error(`${dir} is not in a git repository.`);
  }
  try {
    git(top, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  } catch {
    throw new Error(`${top} has no commit to read.`);
  }
  const name = basename(top);
  const history = gitHistory(top, maxCommits);
  const mined = await mine(name, history);
  const events = mined.events.filter(fitsTheRule);
  return { name, dir: top, history, mined, events, tooLong: mined.events.length - events.length };
}

export interface Run {
  summary: Summary;
  /** The changes at or above the frozen arm's cut, in the order they were made. */
  reported: Reported[];
  scored: Scored[];
  unscored: string[];
  stats: ScorerStats;
}

/**
 * Scores every event of a mined repository and gathers what a report shows of the ones the frozen arm
 * reports. `progress` is told how far the scoring is after each batch.
 */
export async function scoreProject(project: Project, model: { cache: AnswerCache; ask: Ask; cacheOnly: boolean }, progress: (done: number, of: number) => void = () => {}): Promise<Run> {
  const { name, dir, history, mined, events, tooLong } = project;
  const { score, stats } = scorer(model);
  const { shown, close } = reader(() => dir);
  const scored: Scored[] = [];
  const unscored: string[] = [];
  const changes = new Map<string, string>();
  try {
    for (let from = 0; from < events.length; from += BATCH) {
      const inputs: Input[] = [];
      for (const event of events.slice(from, from + BATCH)) {
        try {
          const input = await inputOf(event, shown);
          changes.set(event.id, input.change);
          inputs.push(input);
        } catch {
          // A version of the file that the repository no longer gives, or that no longer parses.
          unscored.push(event.id);
        }
      }
      const batch = await score(inputs);
      scored.push(...batch.scored);
      unscored.push(...batch.unscored);
      progress(Math.min(from + BATCH, events.length), events.length);
    }
  } finally {
    close();
  }

  /**
   * The functions of a file in the newest commit, or nothing when the file is not there or cannot be read.
   * Two functions of a file that share a name are both left out, as they are when a history is mined, so a
   * function that has gained a namesake is reported as gone.
   */
  const today = new Map<string, Promise<Awaited<ReturnType<typeof unitsOf>>["units"] | undefined>>();
  const unitsToday = (path: string) => {
    if (!today.has(path)) {
      today.set(
        path,
        (async () => (await unitsOf(path, git(dir, ["show", `${history.head}:${path}`]))).units)().catch(() => undefined),
      );
    }
    return today.get(path)!;
  };

  const commits = history.commits();
  const byId = new Map(events.map((event) => [event.id, event]));
  const reported: Reported[] = [];
  for (const { id, scores } of scored) {
    if (combinedOf(scores) < REPORT_FROM.combined) continue;
    const event = byId.get(id)!;
    const now = pathToday(commits, event.sha, event.path);
    const units = await unitsToday(now);
    reported.push({ event, scores, change: changes.get(id)!, today: todayOf(event, units?.values()), pathToday: now, subject: git(dir, ["show", "--no-patch", "--format=%s", event.sha]).trim() });
  }

  const summary: Summary = { name, head: history.head, commits: mined.counts.commits, truncated: history.truncated, changes: mined.events.length, tooLong, scored: scored.length, unscored: unscored.length };
  return { summary, reported, scored, unscored, stats };
}
