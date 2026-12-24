// Builds a corpus of real open-source JavaScript and TypeScript, chosen by a seeded random sample of
// GitHub's search index so that neither the rule author nor the prompts influence what gets tested. It is
// what `fetch.ts` is for the HTML rules: the five code rules have so far met only fixtures written by their
// own author, which is exactly where the HTML rules stood before their first corpus (findings §21).
//
//   node scripts/corpus/fetch-code.ts [--seed 1] [--repos 60] [--out corpus-code]
//
// Per repository: a shallow clone of the default branch, then a seeded sample of source files, and the rest
// of the clone deleted so the snapshot stays small. Test files are taken deliberately, because one rule only
// applies to them, and `.jsx`/`.tsx` files are taken deliberately too, because the nine HTML rules read the
// markup in them through `parseJsx`.
//
// The repo keeps the manifest. Snapshots quote other people's code: they stay in gitignored paths and are
// rebuilt from the seed and the commit SHAs the manifest records.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import { parseArgs, promisify } from "node:util";
import { BANDS, isSourcePath, LANGUAGES, LICENCES, looksGenerated, PUSHED_SINCE, random, type Repo, searchPools, shuffled, takeFromPools } from "./github.ts";

const run = promisify(execFile);

const { values } = parseArgs({
  options: { seed: { type: "string", default: "1" }, repos: { type: "string", default: "60" }, out: { type: "string", default: "corpus-code" } },
});

// Kilobytes. A monorepo of a gigabyte costs minutes to clone for the same ten files a small one gives in
// seconds; the search result carries the size, so the clone never starts.
const MAX_REPO_SIZE = 150_000;

// Every process step gets its own deadline: a `git clone` that stalls would otherwise park a worker for good.
const CLONE_TIMEOUT = 180_000;
const GIT_TIMEOUT = 30_000;
const CLONES_AT_ONCE = 4;

// Under 30 lines is a barrel file or a one-line export; over 1,500 is usually a bundle, a fixture dump, or
// a file whose sampled candidates would all come from one place.
const MIN_LINES = 30;
const MAX_LINES = 1_500;

// Files per repository, drawn from the seed. About ten each over sixty repositories is the 500 to 600 files
// the run is for.
const FILES_PER_REPO = [8, 11] as const;
// A repository with almost nothing eligible contributes a biased handful, so it is skipped instead.
const MIN_FILES_PER_REPO = 4;
// One rule applies only to tests and the HTML rules only read files that hold JSX, so neither kind can be
// left to chance. The shares are ceilings per repository, set above the corpus-wide targets of a quarter and
// a fifth because plenty of repositories have no tests to take and most have no JSX at all.
const TEST_SHARE = 0.3;
const JSX_SHARE = 0.35;

type Kind = "source" | "test" | "jsx";

interface ManifestEntry {
  repo: string;
  band: string;
  stars: number;
  license: string;
  sha: string;
  path: string;
  file: string;
  kind: Kind;
  sha256: string;
}

const skipped: Record<string, number> = {};
const skip = (reason: string) => void (skipped[reason] = (skipped[reason] ?? 0) + 1);

const testFile = (path: string) => /(?:^|\/)(?:__tests__|__test__|tests?|specs?|e2e)\//i.test(path) || /\.(?:test|spec)\.[mc]?[jt]sx?$/i.test(path);

function kindOf(path: string): Kind {
  // Test first: `test-title-matches-body` is the only rule that can classify a `.test.tsx` at all, and the
  // HTML rules read the JSX in it either way, because `run()` parses every code file twice.
  if (testFile(path)) return "test";
  return [".jsx", ".tsx"].includes(extname(path)) ? "jsx" : "source";
}

/** Whether a tracked file is source a person wrote, rather than a bundle, a generated file, or a stub. */
function eligible(source: string): boolean {
  const lines = source.split("\n").length;
  return lines >= MIN_LINES && lines <= MAX_LINES && !looksGenerated(source);
}

/**
 * Takes the seeded sample from one clone: a ceiling on tests and on JSX first, then whatever source files
 * are left, so a repository of nothing but components cannot use up the whole quota with one kind.
 */
function sampleFiles(candidates: { path: string; kind: Kind }[], target: number, next: () => number): { path: string; kind: Kind }[] {
  const pool = shuffled(candidates, next);
  const ceilings: Record<Kind, number> = { test: Math.ceil(target * TEST_SHARE), jsx: Math.ceil(target * JSX_SHARE), source: target };
  const taken: { path: string; kind: Kind }[] = [];
  // One kind at a time, the two scarce ones first. Taking the shuffled pool in one pass instead gave a
  // corpus of 19% tests and 10% JSX against targets of 25% and 20%: plain source is the bulk of any
  // repository, so it reached the quota before the kinds only some rules can read were seen at all.
  for (const kind of ["test", "jsx", "source"] as Kind[]) {
    const ofKind = pool.filter((file) => file.kind === kind).slice(0, ceilings[kind]);
    taken.push(...ofKind.slice(0, target - taken.length));
  }
  return taken;
}

const snapshots = `${values.out}/snapshots`;
mkdirSync(snapshots, { recursive: true });

async function take(repo: Repo, band: string, next: () => number): Promise<ManifestEntry[]> {
  const dir = `${snapshots}/${repo.fullName.replace("/", "__")}`;
  rmSync(dir, { recursive: true, force: true });
  // A repository that has been made private or deleted between the search and the clone would otherwise
  // block on a credential prompt until the timeout; this turns it into a failure straight away.
  const git = { timeout: CLONE_TIMEOUT, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 64 * 1024 * 1024 };
  try {
    await run("git", ["clone", "--depth=1", "--single-branch", `--branch=${repo.defaultBranch}`, `https://github.com/${repo.fullName}.git`, dir], git);
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return (skip("clone failed"), []);
  }

  const [{ stdout: sha }, { stdout: tracked }] = await Promise.all([
    run("git", ["-C", dir, "rev-parse", "HEAD"], { ...git, timeout: GIT_TIMEOUT }),
    run("git", ["-C", dir, "ls-files", "-z"], { ...git, timeout: GIT_TIMEOUT }),
  ]);

  const candidates: { path: string; kind: Kind }[] = [];
  const sources = new Map<string, string>();
  for (const path of tracked.split("\0").filter(Boolean)) {
    if (!isSourcePath(path)) continue;
    let source: string;
    try {
      source = readFileSync(`${dir}/${path}`, "utf8");
    } catch {
      // A symlink pointing outside the clone, or a path the filesystem cannot spell.
      continue;
    }
    if (!eligible(source)) continue;
    candidates.push({ path, kind: kindOf(path) });
    sources.set(path, source);
  }
  if (candidates.length < MIN_FILES_PER_REPO) {
    rmSync(dir, { recursive: true, force: true });
    return (skip("too few source files"), []);
  }

  const target = FILES_PER_REPO[0] + Math.floor(next() * (FILES_PER_REPO[1] - FILES_PER_REPO[0] + 1));
  const kept = sampleFiles(candidates, target, next);
  // Everything else goes, history included: the snapshot is the sampled files and nothing more.
  rmSync(dir, { recursive: true, force: true });
  return kept.map(({ path, kind }) => {
    const source = sources.get(path)!;
    const file = `${dir}/${path}`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    return {
      repo: repo.fullName,
      band,
      stars: repo.stargazersCount,
      license: repo.license?.key ?? "unknown",
      sha: sha.trim(),
      path,
      file,
      kind,
      sha256: createHash("sha256").update(source).digest("hex"),
    };
  });
}

const next = random(Number(values.seed));
const wanted = Math.ceil(Number(values.repos) / (BANDS.length * LANGUAGES.length));
const { pools, slices, failedSearches } = await searchPools(next, MAX_REPO_SIZE);
if (failedSearches > 0) skipped["search failed"] = failedSearches;

const manifest = (await takeFromPools(pools, wanted, CLONES_AT_ONCE, next, async (repo, band, seeded) => {
  const entries = await take(repo, band, seeded);
  return entries.length > 0 ? entries : undefined;
})).flat();

manifest.sort((a, b) => a.file.localeCompare(b.file));
writeFileSync(
  `${values.out}/manifest.json`,
  `${JSON.stringify({ seed: Number(values.seed), source: "GitHub search", pushedSince: PUSHED_SINCE, licences: LICENCES, slices, files: manifest }, null, 2)}\n`,
);

const share = (kind: Kind) => `${manifest.filter((entry) => entry.kind === kind).length} ${kind}`;
console.log(`${new Set(manifest.map((entry) => entry.repo)).size} repositories, ${manifest.length} files: ${(["source", "test", "jsx"] as Kind[]).map(share).join(", ")}`);
console.log("skipped:", skipped);
