// Finds, in a repository's history, every change the doc-drift experiment classifies: one that alters a
// documented function's body and leaves its documentation comment as it was. Parser only: no model is asked.
//
// The repository is read through `History`, so the logic can be tested on a history written out in a test.
import { isCodeFile, parseCode } from "../../src/code/parse.ts";
import rule from "../../src/rules/code/doc-matches-function-next.ts";
import { isSourcePath, looksGenerated } from "../corpus/github.ts";

// Characters. A source file a person edits by hand is rarely a tenth of this; what is larger is data.
const MAX_FILE_CHARS = 300_000;

/** Whether a path is JavaScript or TypeScript that people write by hand and the parser reads. */
export const isMinedPath = (path: string): boolean => isCodeFile(path) && isSourcePath(path);

/** Whether a file's contents are source a person wrote, rather than data, a bundle, or generated code. */
export const isHandWritten = (source: string): boolean => source.length <= MAX_FILE_CHARS && !looksGenerated(source);

/** One step of the main line: a commit pushed to it directly, or a merge, compared with what was there before. */
export interface Commit {
  sha: string;
  /** The main line's previous commit. Absent for the repository's first commit. */
  parent?: string;
  /** Seconds since the epoch. */
  time: number;
  /** Files whose contents changed. `pathBefore` differs from `path` when the step renamed the file. */
  changes: { path: string; pathBefore: string }[];
  /** Files renamed with nothing changed in them: `[before, after]`. A function's history follows them. */
  renames: [string, string][];
}

export interface History {
  /** Oldest first. */
  commits(): Commit[];
  /**
   * One changed file as it was before a commit and as the commit left it. A side is absent when the file is
   * missing there or is not source a person wrote.
   */
  show(commit: Commit, change: Commit["changes"][number]): { before?: string; after?: string };
}

/** How a later edit changed the words of a documentation comment. */
export type Edit =
  /** Case, punctuation, or spacing only. */
  | "cosmetic"
  /** Every word that was there is still there, in order: detail was added. */
  | "appended"
  /** Words that were there are gone: the comment said something it no longer says. */
  | "replaced"
  /** The comment was deleted, or cut down to something the rule does not read as documentation. */
  | "removed";

/** The next change to the documentation of an event's function, after the event. */
export interface LaterEdit {
  sha: string;
  /** Whole days between the event and the edit. */
  days: number;
  documentationAfter: string;
  edit: Edit;
  /** Whether the same step also changed the function's body, in which case the edit may be about that change. */
  withCode: boolean;
  /** Documentation comments the step edited without touching their functions. Many means a sweep, not a correction. */
  docsEditedInCommit: number;
  /** Changes to the body between the event and the edit. Any of them could be the one that made the words false. */
  codeChangesBetween: number;
}

export interface Event {
  id: string;
  repo: string;
  sha: string;
  parent: string;
  time: number;
  path: string;
  pathBefore: string;
  name: string;
  container: string;
  /** The first line of the documentation comment, after the change. */
  line: number;
  documentation: string;
  parameters: string;
  bodyBefore: string;
  bodyAfter: string;
  /** Events in the same step. A step with hundreds is a rewrite or a reformat. */
  eventsInCommit: number;
  later?: LaterEdit;
  /** Whether history itself suggests the change made the words false. See `suggestsDrift`. */
  flagged: boolean;
}

export interface Mined {
  counts: {
    commits: number;
    /** File versions compared, before against after. */
    files: number;
    parseFailures: number;
    /** Functions the rule would classify, found on both sides of a step. */
    pairs: number;
    /** Functions left out because another in the file has the same name in the same kind of container. */
    ambiguous: number;
    /** Steps that changed a documentation comment and left its function alone. */
    wordsOnly: number;
    /** Steps that changed a function and its documentation together. */
    both: number;
    events: number;
    flagged: number;
  };
  events: Event[];
}

/** What one repository's file of events holds. */
export interface MinedRepo extends Mined {
  repo: string;
  head: string;
  /** Whether the main line is longer than the miner was told to read, so that only its newest part was. */
  truncated: boolean;
}

// A correction touches the comment it corrects and perhaps a neighbour. In a probe of 11 repositories, one
// step edited 32 comments and nothing else; read, it was a change of terms across a file.
const MAX_DOCS_IN_A_CORRECTION = 3;

/** Words with every run of spacing made one space, so that a comment wrapped differently reads the same. */
export const squash = (text: string) => text.replace(/\s+/g, " ").trim();

// Comments inside a body. `://` and a quote before the slashes are left alone, so that a URL in a string is
// still compared: a changed URL is a change to the code.
const INNER_COMMENT = /\/\*[\s\S]*?\*\/|(?<![:"'`\\])\/\/.*$/gm;

/**
 * A body reduced to what a formatter leaves alone: no comments, no spacing around punctuation, one kind of
 * quote, no semicolons or trailing commas. Two bodies that reduce to the same text differ only in layout, and
 * a step that only reformats a function is not a change to what it does.
 *
 * It works on the text and not on tokens, so it reduces the inside of a string literal as well: `"a + b"`
 * and `"a+b"` come out the same, and a step that changes only that is not mined. The experiment's counts
 * were made with it as it is (findings §37).
 */
export const layoutFree = (body: string): string =>
  // A semicolon becomes a space, not nothing: `a;` and `b` on two lines would otherwise join into `ab`,
  // which the same two lines without the semicolon (`a b`) do not match.
  squash(body.replace(INNER_COMMENT, " ").replace(/;/g, " "))
    .replace(/ ?([^\w$ ]) ?/g, "$1")
    .replace(/['`]/g, '"')
    .replace(/,(?=[)\]}])/g, "");

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? [];

/** How the words of a documentation comment changed between two versions of it. */
export function editOf(before: string, after: string): Edit {
  const [was, is] = [words(before), words(after)];
  if (is.length === 0) return "removed";
  if (was.join("") === is.join("")) return "cosmetic";
  // Appended: the old words are a subsequence of the new ones.
  let found = 0;
  for (const word of is) if (word === was[found]) found++;
  return found === was.length ? "appended" : "replaced";
}

/**
 * Whether history itself suggests an event made the words false: someone later rewrote the comment and
 * left the function alone. It marks events worth labelling and is not a label: of 67 such edits read in the
 * probe, about 18 corrected words that had gone false, and the rest fixed a typo or changed a term.
 */
export const suggestsDrift = (later: LaterEdit | undefined): boolean =>
  later !== undefined && !later.withCode && later.edit === "replaced" && later.docsEditedInCommit <= MAX_DOCS_IN_A_CORRECTION;

interface Unit {
  name: string;
  container: string;
  documentation: string;
  parameters: string;
  body: string;
  line: number;
  /** Whether `doc-matches-function-next` would classify this function. */
  selected: boolean;
}

/**
 * The named functions of one version of a file, keyed so that the same function is found in the next
 * version. A key shared by two functions (the same method name in two classes) identifies neither, so
 * both are left out and counted.
 */
export async function unitsOf(path: string, source: string): Promise<{ units: Map<string, Unit>; ambiguous: number }> {
  const doc = await parseCode(path, source);
  // The rule's own selection, so that the experiment scores the candidates the rule would send and no others.
  const selected = new Set(rule.select(doc).map((candidate) => candidate.loc));
  const units = new Map<string, Unit>();
  const shared = new Set<string>();
  for (const fn of doc.functions) {
    if (fn.name === "") continue;
    const key = [fn.container, fn.accessor ?? "", fn.name].join(" ");
    if (units.has(key) || shared.has(key)) {
      units.delete(key);
      shared.add(key);
      continue;
    }
    units.set(key, { name: fn.name, container: fn.container, documentation: fn.doc, parameters: fn.params, body: fn.body, line: fn.loc.lines?.first ?? fn.loc.line, selected: selected.has(fn.loc) });
  }
  return { units, ambiguous: shared.size };
}

type Kind = "code-only" | "words-only" | "both";

/** One change to one function, in the order the main line made them. */
interface Step {
  kind: Kind;
  sha: string;
  time: number;
  documentationBefore: string;
  documentationAfter: string;
  /** Whether the rule would still classify the function after the step. */
  documented: boolean;
  event?: Event;
}

/** How many functions of a file `doc-matches-function-next` would classify: the measure of a documented repository. */
export const documentedIn = async (path: string, source: string): Promise<number> => [...(await unitsOf(path, source)).units.values()].filter((unit) => unit.selected).length;

/** Every event in `history`, each with the next edit to its documentation when there was one. */
export async function mine(repo: string, history: History): Promise<Mined> {
  const counts: Mined["counts"] = { commits: 0, files: 0, parseFailures: 0, pairs: 0, ambiguous: 0, wordsOnly: 0, both: 0, events: 0, flagged: 0 };
  // A function's history is kept under the first path its file had, so that it survives a rename.
  const firstPath = new Map<string, string>();
  const originOf = (path: string) => firstPath.get(path) ?? path;
  const timelines = new Map<string, Step[]>();
  const docsEdited = new Map<string, number>();
  const events: Event[] = [];

  for (const commit of history.commits()) {
    counts.commits++;
    for (const [before, after] of commit.renames) firstPath.set(after, originOf(before));
    if (commit.parent === undefined) continue;
    const inCommit: Event[] = [];
    for (const change of commit.changes) {
      const { path, pathBefore } = change;
      if (path !== pathBefore) firstPath.set(path, originOf(pathBefore));
      const { before, after } = history.show(commit, change);
      if (before === undefined || after === undefined) continue;
      counts.files++;
      let old, current;
      try {
        [old, current] = [await unitsOf(pathBefore, before), await unitsOf(path, after)];
      } catch {
        counts.parseFailures++;
        continue;
      }
      counts.ambiguous += current.ambiguous;
      for (const [key, is] of current.units) {
        const was = old.units.get(key);
        if (!was || (was.documentation === "" && is.documentation === "")) continue;
        if (was.selected && is.selected) counts.pairs++;
        const code = layoutFree(was.body) !== layoutFree(is.body);
        const said = squash(was.documentation) !== squash(is.documentation);
        if (!code && !said) continue;
        const step: Step = { kind: code && said ? "both" : code ? "code-only" : "words-only", sha: commit.sha, time: commit.time, documentationBefore: was.documentation, documentationAfter: is.documentation, documented: is.selected };
        if (step.kind === "words-only") docsEdited.set(commit.sha, (docsEdited.get(commit.sha) ?? 0) + 1);
        // An event needs a function the rule would classify on both sides: a stub that gains its first
        // body is a function being written, not one being changed under its documentation.
        if (step.kind === "code-only" && was.selected && is.selected) {
          step.event = {
            id: `${repo}@${commit.sha.slice(0, 12)}:${path}#${key.replace(/ +/g, ".")}`,
            repo,
            sha: commit.sha,
            parent: commit.parent,
            time: commit.time,
            path,
            pathBefore,
            name: is.name,
            container: is.container,
            line: is.line,
            documentation: is.documentation,
            parameters: is.parameters,
            bodyBefore: was.body,
            bodyAfter: is.body,
            eventsInCommit: 0,
            flagged: false,
          };
          inCommit.push(step.event);
        }
        const id = `${originOf(path)} :: ${key}`;
        if (!timelines.has(id)) timelines.set(id, []);
        timelines.get(id)!.push(step);
      }
    }
    for (const event of inCommit) event.eventsInCommit = inCommit.length;
    events.push(...inCommit);
  }

  for (const steps of timelines.values()) {
    steps.forEach((step, at) => {
      if (step.kind === "words-only") counts.wordsOnly++;
      if (step.kind === "both") counts.both++;
      if (!step.event) return;
      // The next step that changed the words, however many changes to the body came first.
      const offset = steps.slice(at + 1).findIndex((next) => next.kind !== "code-only");
      if (offset === -1) return;
      const next = steps[at + 1 + offset]!;
      step.event.later = {
        sha: next.sha,
        days: Math.floor((next.time - step.time) / 86_400),
        documentationAfter: next.documentationAfter,
        // A comment deleted from above a function can leave the file's licence header as the comment above
        // it: whatever the rule would no longer read as documentation counts as documentation removed.
        edit: next.documented ? editOf(next.documentationBefore, next.documentationAfter) : "removed",
        withCode: next.kind === "both",
        docsEditedInCommit: docsEdited.get(next.sha) ?? 0,
        codeChangesBetween: offset,
      };
      step.event.flagged = suggestsDrift(step.event.later);
      if (step.event.flagged) counts.flagged++;
    });
  }
  counts.events = events.length;
  return { counts, events };
}
