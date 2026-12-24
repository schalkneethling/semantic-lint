// How a corpus of open-source code is drawn from GitHub: a seeded random sample of the search index, so that
// neither a rule's author nor a prompt influences which repositories are tested. Shared by every script that
// builds such a corpus, because "which repositories" and "which files a person wrote" must mean the same
// thing in each of them.
import { execFile } from "node:child_process";
import { extname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Star bands, sampled equally: a package with 30 stars is written and reviewed very differently from one
// with 50,000, and a corpus taken from the top of a ranking would only ever show the second kind.
export const BANDS = [
  { name: "10-100", stars: "10..100" },
  { name: "100-1k", stars: "100..1000" },
  { name: "1k-10k", stars: "1000..10000" },
  { name: "10k+", stars: ">=10000" },
] as const;

export const LANGUAGES = ["javascript", "typescript"] as const;

// Permissive only: the corpus is read, quoted in a label bench, and discussed in findings.
export const LICENCES = ["mit", "apache-2.0", "bsd-2-clause", "bsd-3-clause", "isc"];

// GitHub search returns at most 1,000 results per query and orders them, so the top of one broad query is the
// same few famous repositories every time. Each slice is narrowed by when the repository was created, and
// which windows a slice uses is drawn from the seed: variety comes from the query, never from a rank.
const WINDOWS = [
  ["2010-01-01", "2013-01-01"],
  ["2013-01-01", "2015-01-01"],
  ["2015-01-01", "2017-01-01"],
  ["2017-01-01", "2019-01-01"],
  ["2019-01-01", "2021-01-01"],
  ["2021-01-01", "2023-01-01"],
  ["2023-01-01", "2026-01-01"],
] as const;
const WINDOWS_PER_SLICE = 3;
const PER_QUERY = 40;

// Two years of no pushes is an abandoned repository, whose code is not what people write today.
export const PUSHED_SINCE = new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

// The HTML fetcher once parked every worker for good on an in-page `fetch` with no timeout (findings §19).
const SEARCH_TIMEOUT = 60_000;

export interface Repo {
  fullName: string;
  stargazersCount: number;
  defaultBranch: string;
  size: number;
  license: { key: string } | null;
}

export interface Slice {
  language: string;
  band: string;
  created: string;
  found: number;
}

export interface Pool {
  language: string;
  band: (typeof BANDS)[number];
  repos: Repo[];
}

/** mulberry32: a small seeded generator, so the same seed always asks for the same corpus. */
export function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** One search slice: a language, a star band, and a window of creation dates. */
async function search(language: string, band: (typeof BANDS)[number], created: string): Promise<Repo[]> {
  const { stdout } = await run(
    "gh",
    [
      "search",
      "repos",
      `pushed:>${PUSHED_SINCE}`,
      `created:${created}`,
      `--language=${language}`,
      `--license=${LICENCES.join(",")}`,
      "--archived=false",
      "--include-forks=false",
      `--stars=${band.stars}`,
      `--limit=${PER_QUERY}`,
      "--json=fullName,stargazersCount,defaultBranch,size,license",
    ],
    { timeout: SEARCH_TIMEOUT, maxBuffer: 16 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as Repo[];
}

/**
 * One pool of repositories per star band and language, each in seeded order and none larger than
 * `maxRepoSize` kilobytes. Every slice is searched before any repository is taken, so the seeded shuffle
 * that orders a pool sees it whole.
 */
export async function searchPools(next: () => number, maxRepoSize: number): Promise<{ pools: Pool[]; slices: Slice[]; failedSearches: number }> {
  const pools: Pool[] = [];
  const slices: Slice[] = [];
  let failedSearches = 0;
  for (const band of BANDS) {
    for (const language of LANGUAGES) {
      const found = new Map<string, Repo>();
      for (const [from, to] of shuffled([...WINDOWS], next).slice(0, WINDOWS_PER_SLICE)) {
        const created = `${from}..${to}`;
        try {
          const repos = await search(language, band, created);
          for (const repo of repos) found.set(repo.fullName, repo);
          slices.push({ language, band: band.name, created, found: repos.length });
        } catch {
          slices.push({ language, band: band.name, created, found: -1 });
          failedSearches++;
        }
      }
      pools.push({ language, band, repos: shuffled([...found.values()], next).filter((repo) => repo.size <= maxRepoSize) });
      console.log(`${band.name} ${language}: ${found.size} repositories found`);
    }
  }
  return { pools, slices, failedSearches };
}

/**
 * Takes `wanted` repositories from each pool, in the pool's seeded order. `take` clones one repository and
 * returns what the corpus keeps of it, or nothing when the repository is skipped; `seen` names repositories
 * that must not be taken, and gains every one that is tried.
 */
export async function takeFromPools<T>(
  pools: Pool[],
  wanted: number,
  atOnce: number,
  next: () => number,
  take: (repo: Repo, band: string, next: () => number) => Promise<T | undefined>,
  seen = new Set<string>(),
): Promise<T[]> {
  const kept: T[] = [];
  for (const { language, band, repos } of pools) {
    let taken = 0;
    let cursor = 0;
    // Clones run a few at a time, in blocks, so that the seeded order of `repos` still decides which
    // repositories are reached: concurrency changes how fast the block finishes, never which repos are in it.
    while (taken < wanted && cursor < repos.length) {
      // Never more clones in flight than repositories still wanted, or a block whose every clone succeeds
      // would leave clones on disk that the manifest does not list.
      const size = Math.min(atOnce, wanted - taken);
      const block = repos.slice(cursor, cursor + size).filter((repo) => !seen.has(repo.fullName));
      cursor += size;
      for (const repo of block) seen.add(repo.fullName);
      // One seeded generator per repository, so a clone that fails cannot shift what every later repo samples.
      const seeds = block.map(() => random(Math.floor(next() * 2 ** 31)));
      for (const result of await Promise.all(block.map((repo, i) => take(repo, band.name, seeds[i]!)))) {
        if (result === undefined) continue;
        kept.push(result);
        taken++;
      }
    }
    console.log(`${band.name} ${language}: ${taken} repositories kept after trying ${cursor}`);
  }
  return kept;
}

const SOURCE_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"];
// Directories nobody writes by hand. `vendor` and `build` are conventions, not guarantees, so
// `looksGenerated` still runs on everything that survives this.
const EXCLUDED_DIRECTORIES = ["node_modules", "dist", "build", "vendor", ".git"];

/** Whether a tracked path is one where people write JavaScript or TypeScript by hand. */
export function isSourcePath(path: string): boolean {
  if (!SOURCE_EXTENSIONS.includes(extname(path))) return false;
  if (path.endsWith(".d.ts") || path.includes(".min.")) return false;
  return !path.split("/").some((segment) => EXCLUDED_DIRECTORIES.includes(segment));
}

// A bundle has no line breaks to speak of, and a code generator says so in a header. Both produce files
// full of candidates that no person wrote and no person will fix.
const MAX_LINE_LENGTH = 500;
const GENERATED_HEADER = /@generated|auto-?generated|automatically generated|do not edit|this file (?:is|was) generated|code generated by/i;
const HEADER_CHARS = 2_000;

/** Whether a file is a bundle or the output of a code generator, rather than source a person wrote. */
export const looksGenerated = (source: string): boolean => GENERATED_HEADER.test(source.slice(0, HEADER_CHARS)) || source.split("\n").some((line) => line.length > MAX_LINE_LENGTH);
