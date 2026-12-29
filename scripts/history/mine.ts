// Step 1 of the doc-drift experiment: mines every clone of a history corpus for events, a change to a
// documented function's body that leaves its documentation comment as it was (see `events.ts`).
// Parser only: no model is asked and no key is needed.
//
//   node scripts/history/mine.ts [--clones corpus-history/clones] [--out corpus-history/events] [--max-commits 6000]
//   node scripts/history/mine.ts --clone <dir> --repo <owner/name> --out <file>
//
// The first form runs the second once per clone, a few at a time, each in a process of its own: one
// repository that cannot be read then costs its own events and nobody else's. The events quote other
// people's code, so they are written to a gitignored path.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { parseArgs, promisify } from "node:util";
import { type Commit, type History, isHandWritten, isMinedPath, mine, type MinedRepo } from "./events.ts";

const { values } = parseArgs({
  options: {
    clones: { type: "string", default: "corpus-history/clones" },
    out: { type: "string", default: "corpus-history/events" },
    "max-commits": { type: "string", default: "6000" },
    clone: { type: "string" },
    repo: { type: "string" },
  },
});

const MINE_TIMEOUT = 45 * 60_000;
// File versions asked of git at once. A step that rewrites thousands of files is read in parts.
const VERSIONS_PER_READ = 200;
// Each worker mines one repository in a process of its own; two cores are left for whoever is at the machine.
const WORKERS = Math.max(1, Math.min(8, availableParallelism() - 2));

/** The main line of a clone: what each commit on the default branch changed, merges included as one step. */
function gitHistory(dir: string, maxCommits: number): History & { head: string; truncated: boolean } {
  const git = (args: string[]) => execFileSync("git", ["-C", dir, "-c", "core.quotePath=false", ...args], { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  // `--first-parent` follows the default branch and compares a merge with the main line before it, so a pull
  // request merged with a merge commit is one step, as it is when squashed. That is the change a reviewer
  // saw, and it keeps the steps in one line: commits of two branches never interleave.
  const log = git(["log", "--first-parent", `--max-count=${maxCommits + 1}`, "--format=%x00%H %ct %P", "--name-status", "-M"]);
  const all = log
    .split("\0")
    .filter(Boolean)
    .map((chunk): Commit => {
      const [head, ...lines] = chunk.trim().split("\n");
      const [sha, time, parent] = head!.split(" ");
      const commit: Commit = { sha: sha!, time: Number(time), ...(parent && { parent }), changes: [], renames: [] };
      for (const [status, a, b] of lines.filter(Boolean).map((line) => line.split("\t"))) {
        if (status === "M" && isMinedPath(a!)) commit.changes.push({ path: a!, pathBefore: a! });
        else if (status === "R100" && isMinedPath(b!)) commit.renames.push([a!, b!]);
        else if (status!.startsWith("R") && isMinedPath(b!)) commit.changes.push({ path: b!, pathBefore: a! });
      }
      return commit;
    });
  // Every file version one step needs is read in a single `git cat-file`: starting a process for each
  // version took longer than parsing it, and a corpus has tens of thousands of steps.
  const versions = new Map<string, string>();
  let loaded = "";
  const load = (commit: Commit) => {
    versions.clear();
    loaded = commit.sha;
    const names = commit.changes.flatMap(({ path, pathBefore }) => [`${commit.parent}:${pathBefore}`, `${commit.sha}:${path}`]);
    for (let from = 0; from < names.length; from += VERSIONS_PER_READ) {
      const asked = names.slice(from, from + VERSIONS_PER_READ);
      const out = execFileSync("git", ["-C", dir, "cat-file", "--batch"], { input: `${asked.join("\n")}\n`, maxBuffer: 1024 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"] });
      // One answer per name, in order: "<id> <type> <bytes>", a line break, the contents, a line break; or
      // "<name> missing" when the commit has no such file.
      let at = 0;
      for (const name of asked) {
        const lineEnd = out.indexOf("\n", at);
        const header = out.subarray(at, lineEnd).toString();
        at = lineEnd + 1;
        if (header.endsWith(" missing")) continue;
        const bytes = Number(header.slice(header.lastIndexOf(" ") + 1));
        const text = out.subarray(at, at + bytes).toString("utf8");
        at += bytes + 1;
        if (isHandWritten(text)) versions.set(name, text);
      }
    }
  };
  return {
    head: all[0]?.sha ?? "",
    truncated: all.length > maxCommits,
    commits: () => all.slice(0, maxCommits).reverse(),
    show(commit, { path, pathBefore }) {
      if (loaded !== commit.sha) load(commit);
      return { before: versions.get(`${commit.parent}:${pathBefore}`), after: versions.get(`${commit.sha}:${path}`) };
    },
  };
}

if (values.clone) {
  const history = gitHistory(values.clone, Number(values["max-commits"]));
  const mined: MinedRepo = { repo: values.repo!, head: history.head, truncated: history.truncated, ...(await mine(values.repo!, history)) };
  writeFileSync(values.out, `${JSON.stringify(mined, null, 1)}\n`);
} else {
  mkdirSync(values.out, { recursive: true });
  const run = promisify(execFile);
  // A clone's directory is named after its repository, with the slash doubled into underscores.
  const clones = readdirSync(values.clones, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const failed: string[] = [];
  const mined: MinedRepo[] = [];
  const queue = [...clones];
  const worker = async () => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const file = `${values.out}/${name}.json`;
      try {
        await run(process.execPath, [import.meta.filename, "--clone", `${values.clones}/${name}`, "--repo", name.replace("__", "/"), "--out", file, "--max-commits", values["max-commits"]], { timeout: MINE_TIMEOUT });
        mined.push(JSON.parse(readFileSync(file, "utf8")) as MinedRepo);
      } catch (error) {
        // The later steps read every file under --out, so neither what an earlier run wrote for this
        // repository nor a part of what this one wrote may stay.
        rmSync(file, { force: true });
        failed.push(`${name}: ${String((error as Error).message).split("\n")[0]}`);
      }
      console.error(`${mined.length + failed.length} of ${clones.length}: ${name}`);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));

  mined.sort((a, b) => b.counts.events - a.counts.events);
  const columns = ["commits", "files", "pairs", "events", "wordsOnly", "both", "flagged"] as const;
  console.log(["repository".padEnd(44), ...columns.map((column) => column.padStart(9))].join(" "));
  for (const { repo, truncated, counts } of mined) console.log([`${repo}${truncated ? " (newest part)" : ""}`.padEnd(44), ...columns.map((column) => String(counts[column]).padStart(9))].join(" "));
  const total = (column: (typeof columns)[number]) => mined.reduce((sum, { counts }) => sum + counts[column], 0);
  console.log(["total".padEnd(44), ...columns.map((column) => String(total(column)).padStart(9))].join(" "));
  const later = mined.flatMap(({ events }) => events).filter((event) => event.later);
  const edits = Map.groupBy(later, (event) => (event.later!.withCode ? "with the code" : event.later!.edit));
  console.log(`\nEvents whose documentation was edited later: ${later.length}. ${[...edits].map(([edit, events]) => `${edit}: ${events.length}`).join(", ")}.`);
  console.log(`Parse failures: ${mined.reduce((sum, { counts }) => sum + counts.parseFailures, 0)}. Names shared by two functions in a file, counted once for each version of the file: ${mined.reduce((sum, { counts }) => sum + counts.ambiguous, 0)}.`);
  if (failed.length > 0) console.log(`\nFailed, with no events written and any from an earlier run removed:\n${failed.join("\n")}`);
}
