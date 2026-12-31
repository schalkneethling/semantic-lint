// Mining one local repository and scoring its changes, against a git repository made here and a stand-in for
// the model. Stand-in answers are cached in temporary directories only, never where real answers are kept.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AnswerCache } from "../src/engine/cache.ts";
import { scoresOf } from "../scripts/history/arms.ts";
import { type Event, mine } from "../scripts/history/events.ts";
import { gitHistory } from "../scripts/history/git-history.ts";
import { type Input, inputOf, scorer } from "../scripts/history/scorer.ts";
import { reader } from "../scripts/history/shown.ts";
import { DESCRIBES, fakeAsk, git } from "./history-stand-ins.ts";

const root = mkdtempSync(join(tmpdir(), "history-scorer-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
const newDir = (name: string) => mkdtempSync(join(root, `${name}-`));
const emptyCache = () => new AnswerCache(newDir("cache"));

const BODY_BEFORE = "{\n  return open(options.timeout ?? 5000);\n}";
const BODY_AFTER = "{\n  return open(options.timeout ?? 30000);\n}";
const documented = (body: string) => `/** Connects to the server. The default timeout is 5000. */\nexport function connect(options) ${body}\n`;

/** A repository whose second commit changes a documented function, in each of `files`, and not its comment. */
function repository(files: string[]): { dir: string; shas: string[] } {
  const dir = newDir("repo");
  git(dir, "init", "--quiet", "--initial-branch=main");
  const shas = [BODY_BEFORE, BODY_AFTER].map((body) => {
    for (const file of files) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), documented(body));
    }
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "Change the client");
    return git(dir, "rev-parse", "HEAD");
  });
  return { dir, shas };
}

/** The changes mined from a repository, as the scorer takes them. */
async function inputsFrom(dir: string): Promise<Input[]> {
  const { events } = await mine("someone/client", gitHistory(dir, 10));
  const { shown, close } = reader(() => dir);
  const inputs: Input[] = [];
  for (const event of events) inputs.push(await inputOf(event, shown));
  close();
  return inputs;
}

const changeQuestions = (asked: { state: string }[]) => asked.map(({ state }) => state).filter((state) => state.includes("body_after"));

test("a change to a documented function's body that leaves its comment is one event", async () => {
  const { dir, shas } = repository(["client.js"]);
  const history = gitHistory(dir, 10);
  assert.equal(history.head, shas[1]);
  assert.equal(history.truncated, false);
  const { events } = await mine("someone/client", history);
  const found = events.map(({ name, sha, parent, bodyBefore, bodyAfter }: Event) => ({ name, sha, parent, bodyBefore, bodyAfter }));
  assert.deepEqual(found, [{ name: "connect", sha: shas[1], parent: shas[0], bodyBefore: BODY_BEFORE, bodyAfter: BODY_AFTER }]);
});

test("a history longer than the miner is told to read is truncated", () => {
  const { dir, shas } = repository(["client.js"]);
  assert.equal(gitHistory(dir, 2).truncated, false);
  const newest = gitHistory(dir, 1);
  assert.equal(newest.truncated, true);
  assert.equal(newest.head, shas[1]);
  assert.deepEqual(newest.commits().map(({ sha }) => sha), [shas[1]]);
});

test("a change gets one score per arm from the model's answers", async () => {
  const inputs = await inputsFrom(repository(["client.js"]).dir);
  const { ask, asked } = fakeAsk();
  const { score, stats } = scorer({ cache: emptyCache(), ask, cacheOnly: false });
  const { scored, unscored } = await score(inputs);
  const side = (contradicted: number) => ({ p: contradicted * DESCRIBES, contradicted, describes: DESCRIBES });
  const [before, after] = [side(0.1), side(0.9)];
  const madeFalse = { bodies: 0.6, lines: 0.7 };
  assert.deepEqual(unscored, []);
  assert.deepEqual(scored, [{ id: inputs[0]!.id, before, after, madeFalse, scores: scoresOf(before, after, madeFalse) }]);
  // The rule on each side of the change, and each of the two questions about it.
  assert.equal(asked.length, 4);
  assert.deepEqual(stats, { requests: 4, cacheHits: 0, inputTokens: 400 });
});

test("with the cache only, a change the cache cannot answer is left unscored and nothing is asked", async () => {
  const inputs = await inputsFrom(repository(["client.js"]).dir);
  const { ask, asked } = fakeAsk();
  const { score, stats } = scorer({ cache: emptyCache(), ask, cacheOnly: true });
  assert.deepEqual(await score(inputs), { scored: [], unscored: [inputs[0]!.id] });
  assert.equal(asked.length, 0);
  assert.equal(stats.requests, 0);
});

test("two copies of one change share their change questions", async () => {
  const inputs = await inputsFrom(repository(["first/client.js", "second/client.js"]).dir);
  assert.equal(inputs.length, 2);
  const { ask, asked } = fakeAsk();
  const { score, stats } = scorer({ cache: emptyCache(), ask, cacheOnly: false });
  const { scored } = await score(inputs);
  assert.deepEqual(scored.map(({ id }) => id), inputs.map(({ id }) => id));
  assert.deepEqual(scored[0]!.scores, scored[1]!.scores);
  const questions = changeQuestions(asked);
  assert.equal(questions.length, 2);
  assert.equal(new Set(questions).size, 2);
  assert.equal(stats.requests, asked.length);
  // The second copy asks nothing. Its six answers are counted as found: the rule's two questions on each side
  // of the change, and the two questions about the change.
  assert.equal(asked.length, 4);
  assert.equal(stats.cacheHits, 6);
});
