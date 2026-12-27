import assert from "node:assert/strict";
import { test } from "node:test";
import { random } from "../scripts/corpus/github.ts";
import type { Event } from "../scripts/history/events.ts";
import { drawByScore, drawEvents } from "../scripts/history/sample.ts";

let made = 0;
/** One event of `repo`'s function `name`: only what the draw reads is filled in. */
const event = (repo: string, name: string, flagged = false): Event => ({
  id: `${repo}#${name}@${made++}`,
  repo,
  sha: `sha-${made}`,
  parent: `sha-${made - 1}`,
  time: made,
  path: "client.js",
  pathBefore: "client.js",
  name,
  container: "scope",
  line: 1,
  documentation: "Connects to the server.",
  parameters: "options",
  bodyBefore: "{ return open(options); }",
  bodyAfter: "{ return open(options, 30000); }",
  eventsInCommit: 1,
  flagged,
});

/** `count` events, each of a function of its own. */
const functions = (repo: string, prefix: string, count: number, flagged = false) => Array.from({ length: count }, (_, n) => event(repo, `${prefix}${n}`, flagged));

const sum = (numbers: number[]) => numbers.reduce((total, n) => total + n, 0);

test("the random half is as large as the flagged half and holds no flagged event", () => {
  const events = [...functions("a/one", "flagged", 3, true), ...functions("a/one", "plain", 20), ...functions("b/two", "plain", 20)];
  const { drawn } = drawEvents(events, { functionsPerRepo: 12, eventsPerFunction: 2 }, random(1));

  const flagged = drawn.filter((item) => item.set === "flagged");
  const others = drawn.filter((item) => item.set === "random");
  assert.equal(flagged.length, 3);
  assert.equal(others.length, 3);
  assert.ok(flagged.every((item) => item.event.flagged));
  assert.ok(others.every((item) => !item.event.flagged));
  assert.equal(new Set(drawn.map((item) => item.event.id)).size, drawn.length);
});

test("one repository gives no more flagged functions than the cap", () => {
  const events = [...functions("a/one", "flagged", 30, true), ...functions("b/two", "flagged", 2, true), ...functions("b/two", "plain", 50)];
  const { drawn, cells } = drawEvents(events, { functionsPerRepo: 5, eventsPerFunction: 2 }, random(2));

  const flaggedFrom = (repo: string) => drawn.filter((item) => item.set === "flagged" && item.event.repo === repo);
  assert.equal(flaggedFrom("a/one").length, 5);
  assert.equal(flaggedFrom("b/two").length, 2);
  // 30 functions, 5 drawn: each drawn event stands for 6.
  assert.ok(flaggedFrom("a/one").every((item) => item.weight === 6));
  assert.deepEqual(cells.find((cell) => cell.repo === "a/one" && cell.set === "flagged"), { repo: "a/one", set: "flagged", events: 30, functions: 30, drawnFunctions: 5, drawn: 5 });
});

test("a function changed many times gives no more events than the cap, and they stand for the rest", () => {
  const often = Array.from({ length: 6 }, () => event("a/one", "connect", true));
  const { drawn } = drawEvents([...often, ...functions("a/one", "plain", 10)], { functionsPerRepo: 12, eventsPerFunction: 2 }, random(3));

  const flagged = drawn.filter((item) => item.set === "flagged");
  assert.equal(flagged.length, 2);
  // 6 events, 2 drawn: each stands for 3.
  assert.deepEqual(flagged.map((item) => item.weight), [3, 3]);
});

test("the random half is spread over the repositories, and each event stands for its repository's share", () => {
  const busy = Array.from({ length: 40 }, () => event("a/one", "connect"));
  const events = [...functions("a/one", "flagged", 4, true), ...busy, ...functions("b/two", "plain", 10), ...functions("c/three", "plain", 2)];
  const { drawn } = drawEvents(events, { functionsPerRepo: 12, eventsPerFunction: 2 }, random(4));

  const others = drawn.filter((item) => item.set === "random");
  assert.equal(others.length, 4);
  const unflagged = { "a/one": 40, "b/two": 10, "c/three": 2 };
  for (const [repo, count] of Object.entries(unflagged)) {
    const mine = others.filter((item) => item.event.repo === repo);
    // Four events over three repositories: one each, and one repository gives a second.
    assert.ok(mine.length === 1 || mine.length === 2);
    assert.ok(mine.every((item) => item.weight === count / mine.length));
  }
});

test("a repository gives the random half no more events than it has", () => {
  const events = [...functions("a/one", "flagged", 6, true), ...functions("a/one", "plain", 1), ...functions("b/two", "plain", 30)];
  const { drawn } = drawEvents(events, { functionsPerRepo: 12, eventsPerFunction: 2 }, random(6));

  const others = drawn.filter((item) => item.set === "random");
  assert.equal(others.filter((item) => item.event.repo === "a/one").length, 1);
  assert.equal(others.filter((item) => item.event.repo === "b/two").length, 5);
});

test("the weights of a repository add up to the events it has", () => {
  const events = [
    ...Array.from({ length: 5 }, () => event("a/one", "connect", true)),
    ...Array.from({ length: 3 }, () => event("a/one", "close", true)),
    ...Array.from({ length: 7 }, () => event("a/one", "send")),
    ...functions("a/one", "plain", 4),
  ];
  const { drawn } = drawEvents(events, { functionsPerRepo: 12, eventsPerFunction: 2 }, random(5));

  // Both flagged functions are drawn, two events of each: 2 × 5/2 + 2 × 3/2.
  assert.equal(sum(drawn.filter((item) => item.set === "flagged").map((item) => item.weight)), 8);
  // Four of the 11 other events are drawn: 4 × 11/4.
  assert.equal(sum(drawn.filter((item) => item.set === "random").map((item) => item.weight)), 11);
});

test("the same seed draws the same sample", () => {
  const events = [...functions("a/one", "flagged", 20, true), ...functions("a/one", "plain", 60), ...functions("b/two", "plain", 60)];
  const ids = (seed: number) => drawEvents(events, { functionsPerRepo: 5, eventsPerFunction: 1 }, random(seed)).drawn.map((item) => item.event.id);

  assert.deepEqual(ids(7), ids(7));
  assert.notDeepEqual(ids(7), ids(8));
});

test("a half with no flagged event draws nothing", () => {
  assert.deepEqual(drawEvents(functions("a/one", "plain", 10), { functionsPerRepo: 12, eventsPerFunction: 2 }, random(1)).drawn, []);
});

// The draw by score: `loud` events are the ones whose name the test's arm is told to report.
/** `count` changes to one function. */
const many = (repo: string, name: string, count: number) => Array.from({ length: count }, () => event(repo, name));
const reports = (names: string[]) => (candidate: Event) => (names.includes(candidate.name) ? ["rise"] : []);

test("a draw by score takes loud events by function and a slice of the quiet ones", () => {
  const events = [...many("a", "loud", 5), ...many("a", "other", 1), ...many("b", "loud", 1), ...Array.from({ length: 20 }, (_, i) => event("c", `quiet${i}`))];
  const { drawn, counts } = drawByScore(events, reports(["loud", "other"]), { functions: 10, eventsPerFunction: 2, quiet: 4 }, random(1));
  assert.deepEqual(counts, { loud: 7, loudFunctions: 3, drawnFunctions: 3, quiet: 20 });
  const loud = drawn.filter((entry) => entry.set === "loud");
  // Two of the five changes to a's function, and the only change to each of the other two.
  assert.equal(loud.length, 4);
  assert.deepEqual(loud.filter((entry) => entry.event.repo === "a" && entry.event.name === "loud").map((entry) => entry.weight), [2.5, 2.5]);
  assert.equal(loud.every((entry) => entry.loudIn.join() === "rise"), true);
  const quiet = drawn.filter((entry) => entry.set === "quiet");
  assert.equal(quiet.length, 4);
  assert.equal(quiet.every((entry) => entry.weight === 5 && entry.loudIn.length === 0), true);
});

test("when fewer loud functions are drawn than there are, each drawn event stands for the ones left out", () => {
  const events = Array.from({ length: 12 }, (_, i) => event("a", `loud${i}`));
  const { drawn } = drawByScore(events, () => ["snapshot"], { functions: 4, eventsPerFunction: 2, quiet: 3 }, random(2));
  assert.equal(drawn.length, 4);
  assert.equal(drawn.every((entry) => entry.weight === 3), true);
});

test("a draw by score takes no event twice, and the same seed gives the same sample", () => {
  const events = [...many("a", "loud", 4), ...Array.from({ length: 30 }, (_, i) => event("b", `fn${i}`))];
  const draw = () => drawByScore(events, reports(["loud", "fn3", "fn7"]), { functions: 2, eventsPerFunction: 1, quiet: 5 }, random(9)).drawn.map((entry) => entry.event.id);
  assert.equal(new Set(draw()).size, draw().length);
  assert.deepEqual(draw(), draw());
});
