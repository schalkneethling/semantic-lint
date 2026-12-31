// A history run on one repository, from its commits to the report, against a git repository made here and a
// stand-in for the model. Stand-in answers are cached in temporary directories only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, test } from "node:test";
import { AnswerCache } from "../src/engine/cache.ts";
import { mineProject, scoreProject } from "../scripts/history/project.ts";
import { fakeAsk, git } from "./history-stand-ins.ts";

const root = mkdtempSync(join(tmpdir(), "history-run-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
const newDir = (name: string) => mkdtempSync(join(root, `${name}-`));
const emptyCache = () => new AnswerCache(newDir("cache"));

const COMMENT = "/** Connects to the server. The default timeout is 5000. */";
const client = (timeout: number, comment = COMMENT) => `${comment}\nexport function connect(options) {\n  return open(options.timeout ?? ${timeout});\n}\n`;

/**
 * A repository in which one commit raises a timeout under a comment that names the old one, and then:
 * the file is renamed, and `then` does whatever a test is about. The last commit touches no code.
 */
function repository(then: (dir: string) => void = () => {}): { dir: string; changed: string; head: string } {
  const dir = newDir("project");
  git(dir, "init", "--quiet", "--initial-branch=main");
  const commit = (message: string) => (git(dir, "add", "--all"), git(dir, "commit", "--quiet", "-m", message), git(dir, "rev-parse", "HEAD"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/client.js"), client(5000));
  commit("Add the client");
  writeFileSync(join(dir, "src/client.js"), client(30000));
  const changed = commit("Wait longer for a slow server");
  renameSync(join(dir, "src/client.js"), join(dir, "src/client.ts"));
  commit("Move the client to TypeScript");
  then(dir);
  writeFileSync(join(dir, "README.md"), "A client.\n");
  return { dir, changed, head: commit("Say what this is") };
}

test("a repository is named after its directory and read whole, whichever of its directories is given", async () => {
  const { dir, changed, head } = repository();
  const project = await mineProject(join(dir, "src"), 100);
  assert.equal(project.name, basename(dir));
  assert.equal(project.history.head, head);
  assert.deepEqual(project.events.map(({ sha, name, path }) => ({ sha, name, path })), [{ sha: changed, name: "connect", path: "src/client.js" }]);
  assert.equal(project.tooLong, 0);
});

test("a directory that is not in a git repository is refused, and named", async () => {
  const dir = newDir("plain");
  await assert.rejects(mineProject(dir, 100), (error: Error) => error.message.includes(dir) && /not (in )?a git repository/.test(error.message));
});

test("a change the score reports comes with its commit, its lines, and where the function stands today", async () => {
  const { dir, changed, head } = repository();
  const { summary, reported, stats } = await scoreProject(await mineProject(dir, 100), { cache: emptyCache(), ask: fakeAsk().ask, cacheOnly: false });
  assert.deepEqual(summary, { name: basename(dir), head, commits: 4, truncated: false, changes: 1, tooLong: 0, scored: 1, unscored: 0 });
  assert.equal(reported.length, 1);
  const [report] = reported;
  assert.equal(report!.event.sha, changed);
  assert.equal(report!.subject, "Wait longer for a slow server");
  assert.equal(report!.pathToday, "src/client.ts");
  assert.equal(report!.today, "unchanged");
  assert.match(report!.change, /^-\s+return open\(options\.timeout \?\? 5000\);$/m);
  assert.match(report!.change, /^\+\s+return open\(options\.timeout \?\? 30000\);$/m);
  assert.equal(stats.requests, 4);
});

test("a comment rewritten since the change is reported as rewritten", async () => {
  const { dir } = repository((dir) => {
    writeFileSync(join(dir, "src/client.ts"), client(30000, "/** Connects to the server. The default timeout is 30000. */"));
    git(dir, "add", "--all");
    git(dir, "commit", "--quiet", "-m", "Correct the comment");
  });
  const { reported } = await scoreProject(await mineProject(dir, 100), { cache: emptyCache(), ask: fakeAsk().ask, cacheOnly: false });
  assert.deepEqual(reported.map(({ today }) => today), ["comment changed"]);
});

test("a function deleted since the change is reported as gone", async () => {
  const { dir } = repository((dir) => {
    rmSync(join(dir, "src/client.ts"));
    git(dir, "add", "--all");
    git(dir, "commit", "--quiet", "-m", "Remove the client");
  });
  const { reported } = await scoreProject(await mineProject(dir, 100), { cache: emptyCache(), ask: fakeAsk().ask, cacheOnly: false });
  assert.deepEqual(reported.map(({ today }) => today), ["gone"]);
});

test("a change the model is quiet about is scored and not reported", async () => {
  const { dir } = repository();
  // No body holds this text, so the stand-in finds the comment contradicted on neither side.
  const { summary, reported } = await scoreProject(await mineProject(dir, 100), { cache: emptyCache(), ask: fakeAsk("nothing holds this").ask, cacheOnly: false });
  assert.equal(summary.scored, 1);
  assert.deepEqual(reported, []);
});

const RUN = resolve(import.meta.dirname, "../scripts/history/run.ts");
/** The command, started in a directory of its own so that its answer cache is not the repository's. */
const run = (...args: string[]) => spawnSync(process.execPath, [RUN, ...args], { cwd: newDir("cwd"), encoding: "utf8" });

test("the command counts the changes and asks nothing when told to mine only", () => {
  const { dir } = repository();
  const out = newDir("out");
  const { status, stdout } = run(dir, "--mine-only", "--out", out);
  assert.equal(status, 0);
  assert.match(stdout, /1 change to a documented function/);
  assert.match(stdout, /up to 4 questions/);
  assert.equal(existsSync(join(out, "report.md")), false);
});

test("the command writes the report and the scores, here from a cache that holds nothing", () => {
  const { dir } = repository();
  const out = join(newDir("out"), "nested");
  const { status, stdout } = run(dir, "--cache-only", "--out", out);
  assert.equal(status, 0);
  assert.match(readFileSync(join(out, "report.md"), "utf8"), /reports none\. 1 could not be scored\./);
  assert.deepEqual(JSON.parse(readFileSync(join(out, "scores.json"), "utf8")).scored, []);
  assert.match(stdout, /report\.md/);
});

test("the command refuses to run without a repository, or with a commit count that is not one", () => {
  assert.notEqual(run().status, 0);
  assert.match(run().stderr, /Usage/);
  const { dir } = repository();
  const bad = run(dir, "--mine-only", "--max-commits", "many");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--max-commits/);
});
