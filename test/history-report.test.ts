import assert from "node:assert/strict";
import { test } from "node:test";
import type { Commit, Event } from "../scripts/history/events.ts";
import { ordered, pathToday, reportOf, todayOf, type Reported, type Summary } from "../scripts/history/report.ts";

const commit = (sha: string, changes: Commit["changes"] = [], renames: Commit["renames"] = []): Commit => ({ sha, parent: "0", time: 0, changes, renames });

test("a file's path today follows every rename made after the change, with or without an edit", () => {
  const commits = [
    commit("a", [{ path: "lib/client.js", pathBefore: "lib/client.js" }]),
    commit("b", [], [["lib/client.js", "src/client.js"]]),
    commit("c", [{ path: "src/client.ts", pathBefore: "src/client.js" }]),
  ];
  assert.equal(pathToday(commits, "a", "lib/client.js"), "src/client.ts");
});

test("a rename made before the change, or of another file, does not move the path", () => {
  const commits = [
    commit("a", [], [["src/client.js", "old/client.js"]]),
    commit("b", [{ path: "src/client.js", pathBefore: "src/client.js" }]),
    commit("c", [], [["src/server.js", "src/client.ts"]]),
  ];
  assert.equal(pathToday(commits, "b", "src/client.js"), "src/client.js");
});

const event: Event = {
  id: "project@abc:src/client.js#connect",
  repo: "project",
  sha: "abc1234567890def",
  parent: "0001234567890def",
  // 2024-03-01, at noon in UTC.
  time: 1709294400,
  path: "src/client.js",
  pathBefore: "src/client.js",
  name: "connect",
  container: "",
  line: 3,
  documentation: "Connects to the server.\nThe default timeout is 5000.",
  parameters: "(options)",
  bodyBefore: "{ return open(options.timeout ?? 5000); }",
  bodyAfter: "{ return open(options.timeout ?? 30000); }",
  eventsInCommit: 1,
  flagged: false,
};
const unit = (documentation: string, body: string, name = "connect") => ({ name, container: "", documentation, body });

test("a function is unchanged today when its words and its body differ from the change's in layout at most", () => {
  assert.equal(todayOf(event, [unit("Connects to the server. The default timeout is 5000.", "{\n  return open(options.timeout ?? 30000)\n}")]), "unchanged");
});

test("a function whose body changed again under the same words is reported as such", () => {
  assert.equal(todayOf(event, [unit(event.documentation, "{ return open(options.timeout ?? 60000); }")]), "function changed");
});

test("a function whose words were rewritten since is reported as such, whatever became of its body", () => {
  assert.equal(todayOf(event, [unit("Connects to the server. The default timeout is 30000.", event.bodyAfter)]), "comment changed");
});

test("a function is gone when its file is, or when the file holds none of its name", () => {
  assert.equal(todayOf(event, undefined), "gone");
  assert.equal(todayOf(event, [unit(event.documentation, event.bodyAfter, "disconnect")]), "gone");
});

test("of two functions of the name, the one that still has the words is the one the change was about", () => {
  assert.equal(todayOf(event, [unit("Another function.", "{}"), unit(event.documentation, event.bodyAfter)]), "unchanged");
});

const reported = (over: Partial<Reported> = {}): Reported => ({
  event,
  scores: { snapshot: 0.9, rise: 0.4, bodies: 0.9, lines: 0.6 },
  change: "-{ return open(options.timeout ?? 5000); }\n+{ return open(options.timeout ?? 30000); }",
  today: "unchanged",
  pathToday: "src/client.js",
  subject: "Wait longer for a slow server",
  ...over,
});
const summary: Summary = { name: "project", head: "fedcba9876543210", commits: 1234, truncated: false, changes: 310, tooLong: 6, scored: 300, unscored: 4 };

test("reports are ordered by what can still be acted on, then by score", () => {
  const low = reported({ scores: { snapshot: 0.9, rise: 0.3, bodies: 0.6, lines: 0.6 } });
  const high = reported();
  const gone = reported({ today: "gone", scores: { snapshot: 1, rise: 0.5, bodies: 1, lines: 1 } });
  const rewritten = reported({ today: "comment changed" });
  const edited = reported({ today: "function changed" });
  assert.deepEqual(ordered([gone, low, rewritten, edited, high]), [high, low, edited, rewritten, gone]);
});

test("a report shows the words, the lines that changed, the commit, and where the function stands today", () => {
  const text = reportOf(summary, [reported()]);
  assert.match(text, /^# Changes that may have made a comment false: project$/m);
  assert.match(text, /1,234 commits/);
  assert.match(text, /`fedcba987654`/);
  assert.match(text, /310 changes/);
  // The combined score: the mean of 0.9, 0.6 and twice the rise of 0.4.
  assert.match(text, /\*\*Score\*\* 0\.77/);
  assert.match(text, /2024-03-01/);
  assert.match(text, /`abc123456789`/);
  assert.match(text, /Wait longer for a slow server/);
  assert.match(text, /```text\nConnects to the server\.\nThe default timeout is 5000\.\n```/);
  assert.match(text, /```diff\n-\{ return open\(options\.timeout \?\? 5000\); \}\n\+\{ return open\(options\.timeout \?\? 30000\); \}\n```/);
  assert.match(text, /The comment and the function are as the change left them/);
});

test("a report names the path a file has today when it was renamed since", () => {
  const text = reportOf(summary, [reported({ pathToday: "src/client.ts" })]);
  assert.match(text, /`src\/client\.js`, now `src\/client\.ts`/);
});

test("words or lines that hold a code fence are fenced with a longer one", () => {
  const text = reportOf(summary, [reported({ event: { ...event, documentation: "Use it like this:\n```js\nconnect()\n```" }, change: "+const fence = '````';" })]);
  assert.match(text, /````text\nUse it like this:\n```js\nconnect\(\)\n```\n````/);
  assert.match(text, /`````diff\n\+const fence = '````';\n`````/);
});

test("a comment that is one long line is broken at spaces, and a word longer than a line is kept whole", () => {
  const word = "x".repeat(120);
  const text = reportOf(summary, [reported({ event: { ...event, documentation: `${"Returns the value. ".repeat(8).trim()} ${word} end` } })]);
  const block = text.match(/```text\n([\s\S]*?)\n```/)![1]!.split("\n");
  assert.deepEqual(block, ["Returns the value. Returns the value. Returns the value. Returns the value. Returns the value.", "Returns the value. Returns the value. Returns the value.", word, "end"]);
});

test("a commit subject cannot start a list, a heading or a link in the report", () => {
  const text = reportOf(summary, [reported({ subject: "Fix `connect` | see [docs](http://example.com)" })]);
  assert.match(text, /``Fix `connect` \| see \[docs\]\(http:\/\/example\.com\)``/);
});

test("a run with nothing to report says so, and says how many changes it read", () => {
  const text = reportOf(summary, []);
  assert.match(text, /reports none/);
  assert.match(text, /300 of them/);
  assert.doesNotMatch(text, /^## /m);
});

test("a history read in part says which part", () => {
  assert.match(reportOf({ ...summary, truncated: true }, []), /the newest 1,234 commits/);
});

test("a run that left changes unscored or out says how many, and a run that left none says nothing of them", () => {
  assert.match(reportOf(summary, []), /6 were left out because the function is longer than the rule reads, and 4 could not be scored/);
  assert.doesNotMatch(reportOf({ ...summary, tooLong: 0, unscored: 0 }, []), /left out|could not be scored/);
});
