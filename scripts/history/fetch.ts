// Builds the corpus of the doc-drift experiment: open-source repositories with their whole history, chosen
// by a seeded random sample of GitHub's search index, as `scripts/corpus/fetch-code.ts` chooses snapshots.
//
//   node scripts/history/fetch.ts [--out corpus-history]
//   node scripts/history/fetch.ts --fresh [--seed 5] [--repos 60] [--out corpus-history]
//
// With a manifest in the output directory, the first form restores the corpus it records: every repository
// that is missing is cloned again, at the commit the manifest gives. Nothing is searched for and the manifest
// is not written. A repository that can no longer be had is named, and the script exits with a failure.
//
// `--fresh`, or an output directory without a manifest, draws a new corpus and writes its manifest over any
// that is there. The same seed does not draw the same corpus twice: it orders what GitHub's search returns
// on the day, and each repository is taken at its newest commit. Only the manifest can bring a corpus back.
//
// The experiment classifies changes to documented functions, so a draw keeps a repository only when it has
// enough of both: functions `doc-matches-function-next` would classify, and commits on its main line. Each
// kept repository is put in the development half or the held-out half here, from the seed, before any event
// is mined or any model asked.
//
// The repo keeps the manifest. Clones hold other people's code, so they stay in a gitignored path.
import { execFile } from "node:child_process";
import { existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { parseArgs, promisify } from "node:util";
import { BANDS, LANGUAGES, LICENCES, PUSHED_SINCE, random, type Repo, searchPools, takeFromPools } from "../corpus/github.ts";
import { CLONE_TIMEOUT, cloneName, CLONES_AT_ONCE, documentedInClone, GIT_OPTIONS as git, HISTORY_TIMEOUT, readRecorded, type Recorded, restore } from "./clones.ts";

const run = promisify(execFile);

const { values } = parseArgs({
  options: { fresh: { type: "boolean", default: false }, seed: { type: "string" }, repos: { type: "string" }, out: { type: "string", default: "corpus-history" } },
});
const seed = Number(values.seed ?? "5");
const size = Number(values.repos ?? "60");

// Kilobytes, history included, as the search result reports it. Every kept clone stays on disk until its
// events are labelled, so sixty of them have to fit beside everything else.
const MAX_REPO_SIZE = 60_000;

// In a probe of 11 repositories, the six with fewer than about 45 documented functions seen across a change
// gave no usable event between them. Both floors are read from the newest commit and the length of the main
// line, never from what the miner later finds.
const MIN_DOCUMENTED = 40;
const MIN_COMMITS = 150;

interface ManifestEntry extends Recorded {
  language: string;
  band: string;
  stars: number;
  license: string;
  /** Functions `doc-matches-function-next` would classify, at `sha`. */
  documented: number;
  /** Commits on the main line, up to `sha`. */
  commits: number;
  split: "development" | "held-out";
}

const skipped: Record<string, number> = {};
const skip = (reason: string) => void (skipped[reason] = (skipped[reason] ?? 0) + 1);

const manifestFile = `${values.out}/manifest.json`;
const clones = `${values.out}/clones`;
const urlOf = (repo: string) => `https://github.com/${repo}.git`;

async function take(repo: Repo, band: string): Promise<Omit<ManifestEntry, "language" | "split"> | undefined> {
  const dir = `${clones}/${cloneName(repo.fullName)}`;
  const drop = (reason: string) => {
    rmSync(dir, { recursive: true, force: true });
    skip(reason);
    return undefined;
  };
  rmSync(dir, { recursive: true, force: true });
  try {
    // The newest commit alone first: most repositories fail the documentation floor, and that is read
    // from one commit in seconds, where a whole history can take minutes.
    await run("git", ["clone", "--depth=1", "--single-branch", `--branch=${repo.defaultBranch}`, urlOf(repo.fullName), dir], { ...git, timeout: CLONE_TIMEOUT });
  } catch {
    return drop("clone failed");
  }

  const documented = await documentedInClone(dir);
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

/** Brings back the corpus the manifest records. */
async function restoreRecorded(): Promise<void> {
  if (values.seed !== undefined || values.repos !== undefined) throw new Error(`--seed and --repos are for a new draw, and ${manifestFile} records a corpus. Add --fresh to replace it, or give another --out.`);
  const outcomes = await restore(readRecorded(manifestFile), clones, urlOf);
  const counts: Record<string, number> = {};
  for (const { repo, outcome, reason } of outcomes) {
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    if (outcome === "not restored") console.error(`${repo} was not restored: ${reason}`);
  }
  const missing = counts["not restored"] ?? 0;
  console.log(`${outcomes.length - missing} of ${outcomes.length} repositories are at the commit ${manifestFile} records.`, counts);
  if (missing > 0) process.exitCode = 1;
}

/** Draws a new corpus from GitHub's search and writes its manifest. */
async function draw(): Promise<void> {
  mkdirSync(clones, { recursive: true });
  const next = random(seed);
  const wanted = Math.ceil(size / (BANDS.length * LANGUAGES.length));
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
    manifestFile,
    `${JSON.stringify({ seed, source: "GitHub search", pushedSince: PUSHED_SINCE, licences: LICENCES, floors: { documented: MIN_DOCUMENTED, commits: MIN_COMMITS, maxRepoSize: MAX_REPO_SIZE }, slices, repos: manifest }, null, 2)}\n`,
  );

  const half = (split: ManifestEntry["split"]) => `${manifest.filter((entry) => entry.split === split).length} ${split}`;
  console.log(`${manifest.length} repositories: ${half("development")}, ${half("held-out")}. The ${alreadySampled} repositories of the snapshot corpora were kept out of the draw.`);
  console.log("skipped:", skipped);
}

await (existsSync(manifestFile) && !values.fresh ? restoreRecorded() : draw());
