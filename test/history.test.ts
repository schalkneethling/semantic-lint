import assert from "node:assert/strict";
import { test } from "node:test";
import { type Commit, editOf, type History, layoutFree, mine, suggestsDrift } from "../scripts/history/events.ts";

const DAY = 86_400;

/** A history of one branch, written as the files each commit holds. A file left out of a commit is unchanged. */
function historyOf(...versions: Record<string, string>[]): History {
  const files: Record<string, string>[] = [];
  const commits = versions.map((changed, at): Commit => {
    files.push({ ...files[at - 1], ...changed });
    const changes = Object.keys(changed).filter((path) => at > 0 && path in files[at - 1]!);
    return { sha: `commit-${at}`, ...(at > 0 && { parent: `commit-${at - 1}` }), time: at * DAY, changes: changes.map((path) => ({ path, pathBefore: path })), renames: [] };
  });
  const at = (sha: string) => files[Number(sha.replace("commit-", ""))]!;
  return { commits: () => commits, show: (commit, { path, pathBefore }) => ({ before: at(commit.parent!)[pathBefore], after: at(commit.sha)[path] }) };
}

const timeout = (doc: string, body: string) => `/** ${doc} */\nexport function connect(options) {\n  ${body}\n}\n`;

test("a body that changes under an untouched documentation comment is an event", async () => {
  const history = historyOf(
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 5000);") },
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 30000);") },
  );
  const { events, counts } = await mine("owner/name", history);

  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event!.id, "owner/name@commit-1:client.js#scope.connect");
  assert.equal(event!.documentation, "Connects to the server. The default timeout is 5000.");
  assert.match(event!.bodyBefore, /5000/);
  assert.match(event!.bodyAfter, /30000/);
  assert.equal(event!.later, undefined);
  assert.equal(event!.flagged, false);
  assert.deepEqual({ pairs: counts.pairs, events: counts.events, flagged: counts.flagged }, { pairs: 1, events: 1, flagged: 0 });
});

test("an event is flagged when the documentation is rewritten later and the function is left alone", async () => {
  const history = historyOf(
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 5000);") },
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 30000);") },
    { "other.js": "export const unrelated = 1;\n" },
    { "client.js": timeout("Connects to the server. The default timeout is 30000.", "return open(options.timeout ?? 30000);") },
  );
  const { events, counts } = await mine("owner/name", history);

  assert.equal(events.length, 1);
  assert.deepEqual(events[0]!.later, {
    sha: "commit-3",
    days: 2,
    documentationAfter: "Connects to the server. The default timeout is 30000.",
    edit: "replaced",
    withCode: false,
    docsEditedInCommit: 1,
    codeChangesBetween: 0,
  });
  assert.equal(events[0]!.flagged, true);
  assert.equal(counts.wordsOnly, 1);
});

test("every change to the body since the documentation last changed could be the one that made it false", async () => {
  const history = historyOf(
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 5000);") },
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 30000);") },
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 30000, options.retries);") },
    { "client.js": timeout("Connects to the server. The default timeout is 30000.", "return open(options.timeout ?? 30000, options.retries);") },
  );
  const { events } = await mine("owner/name", history);

  assert.deepEqual(events.map((event) => [event.sha, event.flagged, event.later?.codeChangesBetween]), [["commit-1", true, 1], ["commit-2", true, 0]]);
});

test("documentation deleted later, leaving a licence header above the function, does not flag the event", async () => {
  const licence = "/* Copyright (c) 2010 A. Person. Licensed under the MIT licence. */\n";
  const history = historyOf(
    { "client.js": licence + timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 5000);") },
    { "client.js": licence + timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 30000);") },
    { "client.js": `${licence}export function connect(options) {\n  return open(options.timeout ?? 30000);\n}\n` },
  );
  const { events } = await mine("owner/name", history);

  assert.equal(events[0]!.later!.edit, "removed");
  assert.equal(events[0]!.flagged, false);
});

test("a function and its documentation changed in one step are not an event", async () => {
  const history = historyOf(
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 5000);") },
    { "client.js": timeout("Connects to the server. The default timeout is 30000.", "return open(options.timeout ?? 30000);") },
  );
  const { events, counts } = await mine("owner/name", history);

  assert.equal(events.length, 0);
  assert.equal(counts.both, 1);
});

test("a later edit made together with another change to the body does not flag the event", async () => {
  const history = historyOf(
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 5000);") },
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 30000);") },
    { "client.js": timeout("Connects to the server and retries. The default timeout is 30000.", "return open(options.timeout ?? 30000, options.retries);") },
  );
  const { events } = await mine("owner/name", history);

  assert.equal(events[0]!.later!.withCode, true);
  assert.equal(events[0]!.flagged, false);
});

test("a step that only reformats a function or edits a comment inside it is not an event", async () => {
  const history = historyOf(
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 5000, 'tcp');") },
    { "client.js": timeout("Connects to the server. The default timeout is 5000.", '// Opens the socket.\n  return open(\n    options.timeout ?? 5000,\n    "tcp",\n  )') },
  );

  assert.equal((await mine("owner/name", history)).events.length, 0);
});

test("a function without documentation, or with too little to contradict, is never an event", async () => {
  const history = historyOf(
    { "client.js": "export function connect(options) {\n  return open(5000);\n}\n/** Closes it. */\nexport function close() {\n  return shut(1);\n}\n" },
    { "client.js": "export function connect(options) {\n  return open(30000);\n}\n/** Closes it. */\nexport function close() {\n  return shut(2);\n}\n" },
  );

  assert.equal((await mine("owner/name", history)).events.length, 0);
});

test("two functions that share a name in the same kind of container are left out, and counted", async () => {
  const classes = (limit: number) => `class A {\n  /** Returns the number of open sockets. */\n  size() {\n    return ${limit};\n  }\n}\nclass B {\n  /** Returns the number of queued requests. */\n  size() {\n    return 2;\n  }\n}\n`;
  const { events, counts } = await mine("owner/name", historyOf({ "pool.js": classes(1) }, { "pool.js": classes(3) }));

  assert.equal(events.length, 0);
  assert.equal(counts.ambiguous, 1);
});

test("a function's history follows its file through a rename", async () => {
  const before = timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 5000);");
  const changed = timeout("Connects to the server. The default timeout is 5000.", "return open(options.timeout ?? 30000);");
  const corrected = timeout("Connects to the server. The default timeout is 30000.", "return open(options.timeout ?? 30000);");
  const files: Record<string, Record<string, string>> = { a: { "client.js": before }, b: { "client.js": changed }, c: { "net/client.js": changed }, d: { "net/client.js": corrected } };
  const history: History = {
    commits: () => [
      { sha: "a", time: 0, changes: [], renames: [] },
      { sha: "b", parent: "a", time: DAY, changes: [{ path: "client.js", pathBefore: "client.js" }], renames: [] },
      { sha: "c", parent: "b", time: 2 * DAY, changes: [], renames: [["client.js", "net/client.js"]] },
      { sha: "d", parent: "c", time: 3 * DAY, changes: [{ path: "net/client.js", pathBefore: "net/client.js" }], renames: [] },
    ],
    show: (commit, { path, pathBefore }) => ({ before: files[commit.parent!]![pathBefore], after: files[commit.sha]![path] }),
  };
  const { events } = await mine("owner/name", history);

  assert.equal(events.length, 1);
  assert.equal(events[0]!.later?.sha, "d");
});

test("layoutFree keeps what a formatter cannot change", () => {
  assert.equal(layoutFree("{ return a + b; }"), layoutFree("{\n  return a+b\n}"));
  assert.equal(layoutFree("{ call('a', [1, 2,]); }"), layoutFree('{ call("a", [1, 2]) }'));
  assert.equal(layoutFree("{\n  var i;\n  var total = 0;\n  return total;\n}"), layoutFree("{\n  var i\n  var total = 0\n  return total\n}"));
  assert.equal(layoutFree("{ for (;;) { step(); } }"), layoutFree("{ for (;;) { step() } }"));
  assert.notEqual(layoutFree('{ fetch("https://example.test/v1"); }'), layoutFree('{ fetch("https://example.test/v2"); }'));
  assert.notEqual(layoutFree('{ throw new Error("not found"); }'), layoutFree('{ throw new Error("notfound"); }'));
});

test("editOf tells a rewrite from an addition and from a change of punctuation", () => {
  assert.equal(editOf("Returns the first match, or null.", "Returns every match."), "replaced");
  assert.equal(editOf("Returns the first match.", "Returns the first match, or null when there is none."), "appended");
  assert.equal(editOf("returns the first match", "Returns the first match."), "cosmetic");
  assert.equal(editOf("Returns the first match.", ""), "removed");
});

test("suggestsDrift leaves out sweeps, additions, and edits made with the code", () => {
  const later = { sha: "s", days: 1, documentationAfter: "x", edit: "replaced", withCode: false, docsEditedInCommit: 1, codeChangesBetween: 0 } as const;
  assert.equal(suggestsDrift(later), true);
  assert.equal(suggestsDrift({ ...later, docsEditedInCommit: 4 }), false);
  assert.equal(suggestsDrift({ ...later, edit: "appended" }), false);
  assert.equal(suggestsDrift({ ...later, withCode: true }), false);
  assert.equal(suggestsDrift(undefined), false);
});
