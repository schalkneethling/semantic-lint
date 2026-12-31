// The history of one clone as the miner reads it. It is kept apart from `mine.ts`, which starts work when it
// is run, so that other commands can import it.
import { execFileSync } from "node:child_process";
import { type Commit, type History, isHandWritten, isMinedPath } from "./events.ts";

// File versions asked of git at once. A step that rewrites thousands of files is read in parts.
const VERSIONS_PER_READ = 200;

/** The main line of a clone: what each commit on the default branch changed, merges included as one step. */
export function gitHistory(dir: string, maxCommits: number): History & { head: string; truncated: boolean } {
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
