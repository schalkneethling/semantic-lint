// What `fetch.ts` does with the clones of a history corpus: count the documented functions in one, and put
// back the clones a manifest records. Apart from the script, which starts work when it is run, so that the
// tests can import it.
//
// A cloned repository is untrusted, and so is a manifest: a repository name becomes a directory and a URL,
// and a commit becomes an argument to git.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { documentedIn, isHandWritten, isMinedPath } from "./events.ts";

const run = promisify(execFile);

export const CLONE_TIMEOUT = 180_000;
export const HISTORY_TIMEOUT = 600_000;
export const GIT_TIMEOUT = 30_000;
export const CLONES_AT_ONCE = 4;

// A repository made private or deleted would otherwise wait on a credential prompt.
export const GIT_OPTIONS = { timeout: GIT_TIMEOUT, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 256 * 1024 * 1024 };

/** The directory of a repository's clone, named after the repository with the slash doubled into underscores. */
export const cloneName = (repo: string): string => repo.replace("/", "__");

/**
 * Runs git on the clone at `dir` and no other repository. Without `--git-dir`, git looks for a repository in
 * the directories above when `dir` is not one, and would find the project this corpus is kept in.
 */
async function inClone(dir: string, args: string[], timeout = GIT_TIMEOUT): Promise<string> {
  const { stdout } = await run("git", ["-C", dir, "--git-dir=.git", "--work-tree=.", ...args], { ...GIT_OPTIONS, timeout });
  return stdout;
}

/** How many functions in a checked-out clone `doc-matches-function-next` would classify. */
export async function documentedInClone(dir: string): Promise<number> {
  const root = realpathSync(dir) + sep;
  let documented = 0;
  for (const path of (await inClone(dir, ["ls-files", "-z"])).split("\0").filter(isMinedPath)) {
    const file = join(dir, path);
    try {
      // A repository can track a symlink to any file on this machine, or to a device whose contents never
      // end. A directory on the way to a regular file can be a symlink too: two tracked names that differ
      // only in case are one name on macOS. So the file has to be a regular one, and has to be in the clone.
      if (!lstatSync(file).isFile() || !realpathSync(file).startsWith(root)) continue;
      const source = readFileSync(file, "utf8");
      if (isHandWritten(source)) documented += await documentedIn(path, source);
    } catch {
      // A tracked file that was not checked out, or one the parser cannot read.
    }
  }
  return documented;
}

/** What a manifest has to say about a repository for its clone to be restored. */
export interface Recorded {
  repo: string;
  sha: string;
}

// `owner/name`, in the characters GitHub allows. The owner cannot start with a dot or a dash, so neither can
// the clone's directory; a name of only dots would lead somewhere else in the URL.
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9_-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}$/;

const isRecorded = (value: unknown): value is Recorded => {
  if (typeof value !== "object" || value === null) return false;
  const { repo, sha } = value as Record<string, unknown>;
  return typeof repo === "string" && REPOSITORY.test(repo) && typeof sha === "string" && SHA.test(sha);
};

/** The repositories a manifest records. Throws, naming the file, when it holds anything else. */
export function readRecorded(file: string): Recorded[] {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (cause) {
    throw new Error(`${file} cannot be read as JSON.`, { cause });
  }
  const repos = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>)["repos"] : undefined;
  if (!Array.isArray(repos) || !repos.every(isRecorded)) throw new Error(`${file} is not a history manifest: it needs a list of repos, each with a repo (owner/name) and a sha (40 hexadecimal digits).`);
  // Compared without case, as macOS compares the directories the clones are written to.
  if (new Set(repos.map(({ repo }) => cloneName(repo).toLowerCase())).size < repos.length) throw new Error(`${file} records two repositories whose clones would share a directory.`);
  return repos;
}

export interface Outcome {
  repo: string;
  outcome: "already there" | "history completed" | "moved" | "cloned" | "not restored";
  /** Why a repository was not restored. */
  reason?: string;
}

/** The line in which git says what went wrong. Part of it can come from the remote, so no control characters. */
function reasonOf(error: unknown): string {
  const { stderr, message, killed } = error as Error & { stderr?: string; killed?: boolean };
  if (killed) return "git took too long";
  const lines = (stderr || message).split("\n").filter(Boolean);
  return (lines.find((line) => /^(?:fatal|error):/.test(line)) ?? lines[0] ?? "git failed").replace(/\p{Cc}/gu, " ");
}

// The recorded commit is asked for by its id, not looked for on a branch: the branch has moved on since, and
// may have been renamed or rewritten. What arrives is that commit and everything before it, nothing newer.
const fetchCommit = (dir: string, url: string, sha: string, ...options: string[]) => inClone(dir, ["fetch", "--quiet", "--no-tags", "--no-auto-maintenance", ...options, url, sha], HISTORY_TIMEOUT);
const checkOut = (dir: string, sha: string) => inClone(dir, ["checkout", "--quiet", "--detach", sha], CLONE_TIMEOUT);

/** Makes the clone in a directory of its own and renames it into place, so that a clone is whole or absent. */
async function cloneAt(clones: string, repo: string, url: string, sha: string): Promise<void> {
  // No owner starts with a dot, so this can only be what an interrupted restore left behind.
  const unfinished = join(clones, `.restoring-${cloneName(repo)}`);
  rmSync(unfinished, { recursive: true, force: true });
  try {
    await run("git", ["init", "--quiet", "--", unfinished], GIT_OPTIONS);
    await fetchCommit(unfinished, url, sha);
    await checkOut(unfinished, sha);
    renameSync(unfinished, join(clones, cloneName(repo)));
  } finally {
    rmSync(unfinished, { recursive: true, force: true });
  }
}

async function restoreOne({ repo, sha }: Recorded, clones: string, urlOf: (repo: string) => string): Promise<Outcome> {
  const dir = join(clones, cloneName(repo));
  if (!existsSync(dir)) {
    await cloneAt(clones, repo, urlOf(repo), sha);
    return { repo, outcome: "cloned" };
  }
  // A clone that is there may hold somebody's work. It is only ever added to or moved, never deleted, and git
  // refuses to move it when that would overwrite an edited file.
  const atRecorded = (await inClone(dir, ["rev-parse", "HEAD"])).trim() === sha;
  if (!atRecorded) {
    try {
      await inClone(dir, ["cat-file", "-e", `${sha}^{commit}`]);
    } catch {
      return { repo, outcome: "not restored", reason: `${dir} is at another commit and does not hold the recorded commit ${sha}. Move it away to have it cloned again.` };
    }
    await checkOut(dir, sha);
  }
  // A draw that was interrupted leaves the newest commit alone, without the history before it.
  const shallow = (await inClone(dir, ["rev-parse", "--is-shallow-repository"])).trim() === "true";
  if (shallow) await fetchCommit(dir, urlOf(repo), sha, "--unshallow");
  return { repo, outcome: !atRecorded ? "moved" : shallow ? "history completed" : "already there" };
}

/**
 * Makes sure every recorded repository has a clone in `clones` with its whole history and with `HEAD` at the
 * recorded commit. One that cannot be restored is reported and does not stop the others. The outcomes are in
 * the order of `recorded`.
 */
export async function restore(recorded: Recorded[], clones: string, urlOf: (repo: string) => string): Promise<Outcome[]> {
  mkdirSync(clones, { recursive: true });
  const outcomes: Outcome[] = [];
  const queue = [...recorded.entries()];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      const [at, entry] = item;
      try {
        outcomes[at] = await restoreOne(entry, clones, urlOf);
      } catch (error) {
        outcomes[at] = { repo: entry.repo, outcome: "not restored", reason: reasonOf(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: CLONES_AT_ONCE }, worker));
  return outcomes;
}
