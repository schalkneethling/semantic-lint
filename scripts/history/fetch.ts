// Builds the corpus of the doc-drift experiment: open-source repositories with their whole history, chosen
// by a seeded random sample of GitHub's search index, as `scripts/corpus/fetch-code.ts` chooses snapshots.
//
//   node scripts/history/fetch.ts [--seed 5] [--repos 60] [--out corpus-history]
//
// The experiment classifies changes to documented functions, so a repository is kept only when it has enough
// of both: functions `doc-matches-function-next` would classify, and commits on its main line. Each kept
// repository is put in the development half or the held-out half here, from the seed, before any event is
// mined or any model asked.
//
// The repo keeps the manifest. Clones hold other people's code: they stay in a gitignored path and are
// rebuilt from the seed and the commit SHAs the manifest records.
import { execFile } from "node:child_process";
import { globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { parseArgs, promisify } from "node:util";
import { BANDS, LANGUAGES, LICENCES, PUSHED_SINCE, random, type Repo, searchPools, takeFromPools } from "../corpus/github.ts";
import { documentedIn, isHandWritten, isMinedPath } from "./events.ts";

const run = promisify(execFile);

const { values } = parseArgs({
  options: { seed: { type: "string", default: "5" }, repos: { type: "string", default: "60" }, out: { type: "string", default: "corpus-history" } },
});

// Kilobytes, history included, as the search result reports it. Every kept clone stays on disk until its
// events are labelled, so sixty of them have to fit beside everything else.
const MAX_REPO_SIZE = 60_000;

// In a probe of 11 repositories, the six with fewer than about 45 documented functions seen across a change
// gave no usable event between them. Both floors are read from the newest commit and the length of the main
// line, never from what the miner later finds.
const MIN_DOCUMENTED = 40;
const MIN_COMMITS = 150;

const CLONE_TIMEOUT = 180_000;
const HISTORY_TIMEOUT = 600_000;
const GIT_TIMEOUT = 30_000;
const CLONES_AT_ONCE = 4;

interface ManifestEntry {
  repo: string;
  language: string;
  band: string;
  stars: number;
  license: string;
  sha: string;
  /** Functions `doc-matches-function-next` would classify, at `sha`. */
  documented: number;
  /** Commits on the main line, up to `sha`. */
  commits: number;
  split: "development" | "held-out";
}

const skipped: Record<string, number> = {};
const skip = (reason: string) => void (skipped[reason] = (skipped[reason] ?? 0) + 1);

const clones = `${values.out}/clones`;
mkdirSync(clones, { recursive: true });

async function take(repo: Repo, band: string): Promise<Omit<ManifestEntry, "language" | "split"> | undefined> {
  const dir = `${clones}/${repo.fullName.replace("/", "__")}`;
  const drop = (reason: string) => {
    rmSync(dir, { recursive: true, force: true });
    skip(reason);
    return undefined;
  };
  rmSync(dir, { recursive: true, force: true });
  // A repository made private or deleted since the search would otherwise wait on a credential prompt.
  const git = { timeout: GIT_TIMEOUT, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 256 * 1024 * 1024 };
  try {
    // The newest commit alone first: most repositories fail the documentation floor, and that is read
    // from one commit in seconds, where a whole history can take minutes.
    await run("git", ["clone", "--depth=1", "--single-branch", `--branch=${repo.defaultBranch}`, `https://github.com/${repo.fullName}.git`, dir], { ...git, timeout: CLONE_TIMEOUT });
  } catch {
    return drop("clone failed");
  }

  const { stdout: tracked } = await run("git", ["-C", dir, "ls-files", "-z"], git);
  let documented = 0;
  for (const path of tracked.split("\0").filter(isMinedPath)) {
    try {
      const source = readFileSync(`${dir}/${path}`, "utf8");
      if (isHandWritten(source)) documented += await documentedIn(path, source);
    } catch {
      // A symlink pointing outside the clone, or a file the parser cannot read.
    }
  }
  if (documented < MIN_DOCUMENTED) return drop("too few documented functions");

  try {
    await run("git", ["-C", dir, "fetch", "--unshallow", "--quiet"], { ...git, timeout: HISTORY_TIMEOUT });
  } catch {
    return drop("history failed");
  }
  const [{ stdout: sha }, { stdout: count }] = await Promise.all([run("git", ["-C", dir, "rev-parse", "HEAD"], git), run("git", ["-C", dir, "rev-list", "--first-parent", "--count", "HEAD"], git)]);
  if (Number(count) < MIN_COMMITS) return drop("too few commits");
  return { repo: repo.fullName, band, stars: repo.stargazersCount, license: repo.license?.key ?? "unknown", sha: sha.trim(), documented, commits: Number(count) };
}

const next = random(Number(values.seed));
const wanted = Math.ceil(Number(values.repos) / (BANDS.length * LANGUAGES.length));
const { pools, slices, failedSearches } = await searchPools(next, MAX_REPO_SIZE);
if (failedSearches > 0) skipped["search failed"] = failedSearches;

// A repository the snapshot corpora sampled is one whose documentation the rule's wording was tuned on.
const seen = new Set(globSync("corpus-code*/manifest.json").flatMap((file) => (JSON.parse(readFileSync(file, "utf8")) as { files: { repo: string }[] }).files.map((entry) => entry.repo)));
const alreadySampled = seen.size;

const manifest: ManifestEntry[] = [];
for (const pool of pools) {
  const kept = await takeFromPools([pool], wanted, CLONES_AT_ONCE, next, (repo, band) => take(repo, band), seen);
  // Halves alternate within a pool, so each has the same mix of star bands and languages; the seed
  // decides which half a pool starts with.
  const first = next() < 0.5 ? 0 : 1;
  kept.forEach((entry, at) => manifest.push({ ...entry, language: pool.language, split: (at + first) % 2 === 0 ? "development" : "held-out" }));
}

manifest.sort((a, b) => a.repo.localeCompare(b.repo));
writeFileSync(
  `${values.out}/manifest.json`,
  `${JSON.stringify({ seed: Number(values.seed), source: "GitHub search", pushedSince: PUSHED_SINCE, licences: LICENCES, floors: { documented: MIN_DOCUMENTED, commits: MIN_COMMITS, maxRepoSize: MAX_REPO_SIZE }, slices, repos: manifest }, null, 2)}\n`,
);

const half = (split: ManifestEntry["split"]) => `${manifest.filter((entry) => entry.split === split).length} ${split}`;
console.log(`${manifest.length} repositories: ${half("development")}, ${half("held-out")}. The ${alreadySampled} repositories of the snapshot corpora were kept out of the draw.`);
console.log("skipped:", skipped);
