// What a labeller and an arm are shown of one mined event: the documentation, the function before and
// after, the lines that differ, and both versions of the file with the line the documentation starts on.
// The draw writes it to disk for a labeller; the classifier reads it straight from the clone.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { limits } from "../../src/rules/limits.ts";
import { cloneName } from "./clones.ts";
import { type Event, unitsOf } from "./events.ts";

/**
 * The rule sends the first `limits.codeChars` characters of a body. A change beyond that is one no arm of
 * the experiment is shown, so a function longer than the limit on either side is left out of the experiment.
 */
export const fitsTheRule = (event: Event): boolean => Math.max(event.bodyBefore.length, event.bodyAfter.length) <= limits.codeChars;

/** One version of the event's file. */
export interface Version {
  /** The path the file had in its repository, which says what language it is in. */
  path: string;
  source: string;
  /** The first line of the documentation comment. Absent when the function could not be found again. */
  line: number | undefined;
}

export interface Shown {
  name: string;
  documentation: string;
  bodyBefore: string;
  bodyAfter: string;
  /** The lines a change took out of the body (`-`) and put in (`+`), with three unchanged lines around each run. */
  change: string;
  before: Version;
  after: Version;
}

// Versions of files kept after they are read. A step that changes six functions of one file is six events
// that read the same two versions, one after the other, and parsing a large file is the slow part.
const KEPT = 16;

/** Where a corpus keeps the clone of each of its repositories. */
export const clonesOf = (corpus: string) => (repo: string): string => `${corpus}/clones/${cloneName(repo)}`;

/**
 * Reads events out of clones, where `cloneOf` gives the directory of a repository's clone. Call `close` when
 * done: it holds a scratch directory.
 */
export function reader(cloneOf: (repo: string) => string): { shown(event: Event): Promise<Shown>; close(): void } {
  const scratch = mkdtempSync(join(tmpdir(), "history-shown-"));
  const kept = new Map<string, Promise<{ source: string; units: Awaited<ReturnType<typeof unitsOf>>["units"] }>>();

  /** One version of a file, read from the clone the event was mined from, and the functions in it. */
  function versionOf(event: Event, commit: string, path: string) {
    const key = [event.repo, commit, path].join("\0");
    let version = kept.get(key);
    if (version === undefined) {
      const source = execFileSync("git", ["-C", cloneOf(event.repo), "show", `${commit}:${path}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
      version = unitsOf(path, source).then(({ units }) => ({ source, units }));
      kept.set(key, version);
      if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
    }
    return version;
  }

  function changeOf(event: Event): string {
    const [before, after] = [join(scratch, "before"), join(scratch, "after")];
    writeFileSync(before, `${event.bodyBefore}\n`);
    writeFileSync(after, `${event.bodyAfter}\n`);
    // `diff` exits with 1 when the files differ, which is every time here. The first two lines name the files.
    return spawnSync("diff", ["-U3", before, after], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).stdout.split("\n").slice(2).join("\n");
  }

  async function side(event: Event, commit: string, path: string, body: string): Promise<Version> {
    const { source, units } = await versionOf(event, commit, path);
    // The first line of the function's documentation comment in this version of its file.
    const line = [...units.values()].find((unit) => unit.name === event.name && unit.container === event.container && unit.body === body)?.line;
    return { path, source, line };
  }

  return {
    shown: async (event) => ({
      name: event.name,
      documentation: event.documentation,
      bodyBefore: event.bodyBefore,
      bodyAfter: event.bodyAfter,
      change: changeOf(event),
      before: await side(event, event.parent, event.pathBefore, event.bodyBefore),
      after: await side(event, event.sha, event.path, event.bodyAfter),
    }),
    close: () => rmSync(scratch, { recursive: true }),
  };
}

/**
 * A chunk size of 0 would write empty item files without end, and one that is not a number would write none.
 * The draw commands ask this before their first write, so that a mistyped size leaves no half-drawn round.
 */
export function assertChunkSize(size: number): void {
  if (!Number.isInteger(size) || size < 1) throw new Error(`--chunk-size takes a positive whole number, not ${size}.`);
}

/**
 * Writes what a labeller reads under `dir`: both versions of each event's file under `files/<id>/`, and
 * `items-<n>.json`, `chunkSize` items to a file. An item names its id and nothing else about where the
 * event came from: not the repository, the commit, or why it was drawn.
 */
export async function writeItems(dir: string, entries: { id: string; event: Event }[], chunkSize: number, shown: (event: Event) => Promise<Shown>): Promise<{ chunks: number; lineNotFound: number }> {
  assertChunkSize(chunkSize);
  const items = [];
  for (const { id, event } of entries) {
    const { before, after, ...words } = await shown(event);
    const files = { before: `${dir}/files/${id}/before${extname(before.path)}`, after: `${dir}/files/${id}/after${extname(after.path)}` };
    mkdirSync(`${dir}/files/${id}`, { recursive: true });
    writeFileSync(files.before, before.source);
    writeFileSync(files.after, after.source);
    items.push({ id, ...words, before: { file: files.before, line: before.line }, after: { file: files.after, line: after.line } });
  }
  const chunks = Math.ceil(items.length / chunkSize);
  for (let n = 0; n < chunks; n++) writeFileSync(`${dir}/items-${n}.json`, `${JSON.stringify(items.slice(n * chunkSize, (n + 1) * chunkSize), null, 1)}\n`);
  return { chunks, lineNotFound: items.filter((item) => item.before.line === undefined || item.after.line === undefined).length };
}
