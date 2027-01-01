// Restoring the history corpus and reading an untrusted clone, against git repositories made here. Nothing in
// this file may reach the network: git is allowed local repositories only, and `gh` is a stub.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { documentedInClone, readRecorded, type Recorded, restore } from "../scripts/history/clones.ts";

// The settings of whoever runs the tests, signed commits for one, must not decide what they do.
Object.assign(process.env, {
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Someone",
  GIT_AUTHOR_EMAIL: "someone@example.com",
  GIT_COMMITTER_NAME: "Someone",
  GIT_COMMITTER_EMAIL: "someone@example.com",
});
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[name];

const root = mkdtempSync(join(tmpdir(), "history-fetch-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
const newDir = (name: string) => mkdtempSync(join(root, `${name}-`));

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const documented = (name: string) => `/** Connects to the server. The default timeout is 5000. */\nexport function ${name}(options) {\n  return open(options.timeout ?? 5000);\n}\n`;

/** A repository with `commits` commits, and a bare copy of it that stands in for the one on GitHub. */
function remote(name: string, commits: number): { work: string; url: string; shas: string[]; commit: () => string } {
  const dir = newDir(name);
  const work = join(dir, "work");
  const url = join(dir, "remote.git");
  git(dir, "init", "--quiet", "--initial-branch=main", work);
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", url);
  const shas: string[] = [];
  const commit = () => {
    writeFileSync(join(work, "client.js"), `${documented("connect")}// ${shas.length}\n`);
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", `Change ${shas.length}`);
    git(work, "push", "--quiet", "--force", url, "HEAD:main");
    const sha = git(work, "rev-parse", "HEAD");
    shas.push(sha);
    return sha;
  };
  for (let i = 0; i < commits; i++) commit();
  return { work, url, shas, commit };
}

const noUrl = (repo: string): string => assert.fail(`${repo} must not be downloaded`);
const ABSENT = "0123456789".repeat(4);

test("a tracked symlink is not read, and the regular files beside it still count", async () => {
  const dir = newDir("clone");
  git(dir, "init", "--quiet");
  const outside = join(newDir("outside"), "secret.js");
  writeFileSync(outside, documented("secret"));
  writeFileSync(join(dir, "client.js"), documented("connect"));
  symlinkSync(outside, join(dir, "linked.js"));
  git(dir, "add", ".");

  assert.match(git(dir, "ls-files"), /linked\.js/);
  assert.equal(await documentedInClone(dir), 1);
});

test("a tracked symlink to a device that never ends does not hang the count", { timeout: 20_000 }, async () => {
  const dir = newDir("clone");
  git(dir, "init", "--quiet");
  writeFileSync(join(dir, "client.js"), documented("connect"));
  symlinkSync("/dev/zero", join(dir, "endless.js"));
  git(dir, "add", ".");

  assert.equal(await documentedInClone(dir), 1);
});

// Two tracked names that differ only in case are one name on macOS and Windows, so a repository can put a
// symlink where the directory of another tracked file belongs. Swapping the directory gives the same state.
test("a regular file reached through a symlinked directory is not read", async () => {
  const dir = newDir("clone");
  git(dir, "init", "--quiet");
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib", "inner.js"), documented("inner"));
  writeFileSync(join(dir, "client.js"), documented("connect"));
  git(dir, "add", ".");
  const outside = join(newDir("outside"), "lib");
  renameSync(join(dir, "lib"), outside);
  symlinkSync(outside, join(dir, "lib"));

  assert.equal(await documentedInClone(dir), 1);
});

test("a missing clone is restored at the recorded commit, with its whole history, after the branch moved on", async () => {
  const source = remote("project", 3);
  const sha = source.shas[2]!;
  source.commit();
  const clones = join(newDir("out"), "clones");

  const outcomes = await restore([{ repo: "someone/project", sha }], clones, () => source.url);

  const clone = join(clones, "someone__project");
  assert.deepEqual(outcomes, [{ repo: "someone/project", outcome: "cloned" }]);
  assert.equal(git(clone, "rev-parse", "HEAD"), sha);
  assert.equal(git(clone, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "HEAD is detached");
  assert.equal(git(clone, "rev-list", "--count", "HEAD"), "3");
  assert.equal(git(clone, "rev-parse", "--is-shallow-repository"), "false");
  assert.equal(git(clone, "status", "--porcelain"), "");
  assert.match(readFileSync(join(clone, "client.js"), "utf8"), /\/\/ 2\n$/);
  assert.deepEqual(readdirSync(clones), ["someone__project"], "no half-made clone is left beside it");
});

test("a clone already at the recorded commit is left alone", async () => {
  const source = remote("project", 2);
  const clones = newDir("clones");
  const clone = join(clones, "someone__project");
  git(clones, "clone", "--quiet", source.url, clone);
  writeFileSync(join(clone, "client.js"), "// edited by hand\n");
  const before = statSync(join(clone, ".git")).mtimeMs;

  const outcomes = await restore([{ repo: "someone/project", sha: source.shas[1]! }], clones, noUrl);

  assert.deepEqual(outcomes, [{ repo: "someone/project", outcome: "already there" }]);
  assert.equal(git(clone, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(readFileSync(join(clone, "client.js"), "utf8"), "// edited by hand\n");
  assert.equal(statSync(join(clone, ".git")).mtimeMs, before);
});

test("a clone at the recorded commit that holds only part of the history gains the rest", async () => {
  const source = remote("project", 3);
  const clones = newDir("clones");
  const clone = join(clones, "someone__project");
  git(clones, "clone", "--quiet", "--depth=1", `file://${source.url}`, clone);
  assert.equal(git(clone, "rev-list", "--count", "HEAD"), "1");

  const outcomes = await restore([{ repo: "someone/project", sha: source.shas[2]! }], clones, () => source.url);

  assert.deepEqual(outcomes, [{ repo: "someone/project", outcome: "history completed" }]);
  assert.equal(git(clone, "rev-list", "--count", "HEAD"), "3");
  assert.equal(git(clone, "rev-parse", "HEAD"), source.shas[2]);
});

test("a clone at another commit is moved to the recorded one when it holds it", async () => {
  const source = remote("project", 3);
  const clones = newDir("clones");
  const clone = join(clones, "someone__project");
  git(clones, "clone", "--quiet", source.url, clone);

  const outcomes = await restore([{ repo: "someone/project", sha: source.shas[0]! }], clones, noUrl);

  assert.deepEqual(outcomes, [{ repo: "someone/project", outcome: "moved" }]);
  assert.equal(git(clone, "rev-parse", "HEAD"), source.shas[0]);
  assert.equal(git(clone, "rev-parse", "main"), source.shas[2], "the branch stays where it was");
});

test("a clone at another commit is reported, and kept, when moving it would lose an edit or it lacks the commit", async () => {
  const source = remote("project", 2);
  const clones = newDir("clones");
  const edited = join(clones, "someone__edited");
  const behind = join(clones, "someone__behind");
  git(clones, "clone", "--quiet", source.url, edited);
  git(clones, "clone", "--quiet", source.url, behind);
  writeFileSync(join(edited, "client.js"), "// edited by hand\n");

  const outcomes = await restore(
    [
      { repo: "someone/edited", sha: source.shas[0]! },
      { repo: "someone/behind", sha: ABSENT },
    ],
    clones,
    noUrl,
  );

  assert.deepEqual(outcomes.map(({ outcome }) => outcome), ["not restored", "not restored"]);
  assert.match(outcomes[1]!.reason!, /does not hold the recorded commit/);
  assert.equal(readFileSync(join(edited, "client.js"), "utf8"), "// edited by hand\n");
  for (const clone of [edited, behind]) assert.equal(git(clone, "rev-parse", "HEAD"), source.shas[1]);
});

test("a commit the remote does not have is reported, and the other repositories are still restored", async () => {
  const source = remote("project", 2);
  const clones = newDir("clones");

  const outcomes = await restore(
    [
      { repo: "someone/rewritten", sha: ABSENT },
      { repo: "someone/deleted", sha: source.shas[0]! },
      { repo: "someone/project", sha: source.shas[0]! },
    ],
    clones,
    (repo) => (repo === "someone/deleted" ? join(root, "nowhere.git") : source.url),
  );

  assert.deepEqual(outcomes.map(({ repo, outcome }) => [repo, outcome]), [["someone/rewritten", "not restored"], ["someone/deleted", "not restored"], ["someone/project", "cloned"]]);
  for (const { reason } of outcomes.slice(0, 2)) assert.ok(reason);
  assert.deepEqual(readdirSync(clones), ["someone__project"]);
});

// Git looks for a repository in the directories above when the one it is given is not one. The clones live
// inside this project's own repository, so a careless `git -C` would move the project to another commit.
test("a directory that is not a clone is reported, and the repository around it is not touched", async () => {
  const source = remote("project", 2);
  const clones = join(source.work, "clones");
  mkdirSync(join(clones, "someone__project"), { recursive: true });

  const outcomes = await restore([{ repo: "someone/project", sha: source.shas[0]! }], clones, noUrl);

  assert.equal(outcomes[0]!.outcome, "not restored");
  assert.equal(git(source.work, "rev-parse", "HEAD"), source.shas[1]);
});

test("the committed manifest is one that can be restored", () => {
  assert.equal(readRecorded(join(import.meta.dirname, "../corpus-history/manifest.json")).length, 64);
});

test("a manifest that is not one is refused by name, unsafe repository names and commits included", () => {
  const file = join(newDir("manifest"), "manifest.json");
  const sha = "a".repeat(40);
  const refused: unknown[] = [
    null,
    [],
    {},
    { repos: "someone/project" },
    { repos: [null] },
    { repos: [{ repo: "someone/project" }] },
    ...["project", "someone/project/more", "../project", "someone/..", "someone/.", "/project", "-c/project", "someone/pro ject", "someone/project\n", "someone\\x/project", "https://example.com/x"].map((repo) => ({ repos: [{ repo, sha }] })),
    ...["main", "--force", "a".repeat(39), `${sha}\n`].map((bad) => ({ repos: [{ repo: "someone/project", sha: bad }] })),
    // Both would be written to one directory, which on macOS ignores case.
    { repos: [{ repo: "someone/project", sha }, { repo: "Someone/Project", sha }] },
  ];
  for (const manifest of refused) {
    writeFileSync(file, JSON.stringify(manifest));
    assert.throws(() => readRecorded(file), (error: Error) => error.message.includes(file), JSON.stringify(manifest));
  }
  writeFileSync(file, "{ not JSON");
  assert.throws(() => readRecorded(file), (error: Error) => error.message.includes(file));

  const recorded: Recorded[] = [{ repo: "someone/project.js", sha }];
  writeFileSync(file, JSON.stringify({ repos: recorded }));
  assert.deepEqual(readRecorded(file), recorded);
});

/** Runs the script itself, with a `gh` that finds no repositories and leaves a file behind when it is asked. */
function fetchScript(out: string, ...args: string[]) {
  const bin = newDir("bin");
  const asked = join(bin, "asked");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch "${asked}"\necho "[]"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const script = join(import.meta.dirname, "../scripts/history/fetch.ts");
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, "--out", out, ...args], { cwd: bin, encoding: "utf8", env: { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"]}` } });
  return { status, stdout, stderr, searched: existsSync(asked) };
}

/** An output directory whose manifest records one repository that is there and one that cannot be had. */
function recordedCorpus(repos: string[]) {
  const source = remote("project", 2);
  const out = newDir("out");
  git(out, "clone", "--quiet", source.url, join(out, "clones", "someone__project"));
  // Not how the script would lay it out, so that a manifest read and written back would differ.
  const manifest = JSON.stringify({ seed: 5, repos: repos.map((repo) => ({ repo, sha: source.shas[1], split: "held-out" })) });
  writeFileSync(join(out, "manifest.json"), manifest);
  return { out, manifest, now: () => readFileSync(join(out, "manifest.json"), "utf8") };
}

test("the script restores a recorded corpus without searching or writing the manifest", () => {
  const { out, manifest, now } = recordedCorpus(["someone/project"]);
  const { status, stdout, searched } = fetchScript(out);

  assert.equal(status, 0);
  assert.match(stdout, /1 of 1 repositories/);
  assert.equal(searched, false);
  assert.equal(now(), manifest);
});

test("the script exits with a failure, naming what it could not restore", () => {
  const { out, manifest, now } = recordedCorpus(["someone/project", "someone/gone"]);
  const { status, stdout, stderr, searched } = fetchScript(out);

  assert.equal(status, 1);
  assert.match(stdout, /1 of 2 repositories/);
  assert.match(stderr, /someone\/gone/);
  assert.equal(searched, false);
  assert.equal(now(), manifest);
});

test("options that only a new draw uses are refused when there is a corpus to restore", () => {
  const { out, manifest, now } = recordedCorpus(["someone/project"]);
  const { status, stderr, searched } = fetchScript(out, "--seed", "6");

  assert.equal(status, 1);
  assert.match(stderr, /--fresh/);
  assert.equal(searched, false);
  assert.equal(now(), manifest);
});

test("an invalid manifest stops the script, and is not replaced by a new draw", () => {
  const out = newDir("out");
  writeFileSync(join(out, "manifest.json"), "{}");
  const { status, stderr, searched } = fetchScript(out);

  assert.equal(status, 1);
  assert.ok(stderr.includes(join(out, "manifest.json")));
  assert.equal(searched, false);
  assert.equal(readFileSync(join(out, "manifest.json"), "utf8"), "{}");
});

test("the script draws a new corpus when there is no manifest, and when --fresh asks for one", () => {
  const empty = join(newDir("out"), "corpus");
  assert.deepEqual([fetchScript(empty).searched, existsSync(join(empty, "clones"))], [true, true]);
  assert.equal((JSON.parse(readFileSync(join(empty, "manifest.json"), "utf8")) as { seed: number }).seed, 5);

  const { out, manifest, now } = recordedCorpus(["someone/project"]);
  const { status, searched } = fetchScript(out, "--fresh", "--seed", "6");
  assert.deepEqual([status, searched], [0, true]);
  assert.notEqual(now(), manifest);
  assert.equal((JSON.parse(now()) as { seed: number }).seed, 6);
});
