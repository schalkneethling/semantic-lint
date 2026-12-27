// Chooses which mined events a labeller reads. Pure: the events and the random numbers are passed in, so the
// choice can be tested without a repository.
//
// Events history flagged are rare (about 1 in 40) and are where the drift is expected, so all of them
// cannot be left to chance: they are drawn at a far higher rate than the rest. Each drawn event carries a
// weight, the number of events it stands for, which undoes that when a rate is worked out.
import { shuffled } from "../corpus/github.ts";
import type { Event } from "./events.ts";

export interface Drawn {
  event: Event;
  /** `flagged`: history suggests the change made the words false. `random`: any other event. */
  set: "flagged" | "random";
  /** Events of the same repository and set that this one stands for. */
  weight: number;
}

/** What one repository gave one set, for the record of how the sample was drawn. */
export interface Cell {
  repo: string;
  set: Drawn["set"];
  events: number;
  functions: number;
  drawnFunctions: number;
  drawn: number;
}

export interface DrawOptions {
  /** Flagged functions taken from one repository at most, so that one project's habits cannot fill the sample. */
  functionsPerRepo: number;
  /** Events taken from one flagged function at most. */
  eventsPerFunction: number;
}

// A flagged function's events are the changes one later correction may be about. They are drawn as a
// group, so that a function changed six times before its correction does not take six places in the sample.
const functionOf = (event: Event) => `${event.path} ${event.container} ${event.name}`;

/**
 * Up to `functions` functions of one repository's flagged events, and up to `perFunction` events of each.
 * Both choices are by lot, so the weight is exact: with F functions of which f are drawn, and k of a
 * function's m events drawn, each drawn event stands for (F / f) × (m / k) events.
 */
function drawFlagged(events: Event[], functions: number, perFunction: number, next: () => number): { drawn: Drawn[]; cell: Omit<Cell, "repo"> } {
  const groups = [...Map.groupBy(events, functionOf).values()];
  const chosen = shuffled(groups, next).slice(0, functions);
  const drawn = chosen.flatMap((group) => {
    const taken = shuffled(group, next).slice(0, perFunction);
    return taken.map((event): Drawn => ({ event, set: "flagged", weight: (groups.length / chosen.length) * (group.length / taken.length) }));
  });
  return { drawn, cell: { set: "flagged", events: events.length, functions: groups.length, drawnFunctions: chosen.length, drawn: drawn.length } };
}

/**
 * The sample for one half of the corpus: flagged events under the per-repository cap, and as many of the
 * other events, taken from the repositories in turn.
 */
export function drawEvents(events: Event[], options: DrawOptions, next: () => number): { drawn: Drawn[]; cells: Cell[] } {
  const repos = [...Map.groupBy(events, (event) => event.repo)].sort(([a], [b]) => a.localeCompare(b));
  const drawn: Drawn[] = [];
  const cells: Cell[] = [];

  for (const [repo, mine] of repos) {
    const flagged = drawFlagged(mine.filter((event) => event.flagged), options.functionsPerRepo, options.eventsPerFunction, next);
    drawn.push(...flagged.drawn);
    cells.push({ repo, ...flagged.cell });
  }
  const wanted = drawn.length;

  // One more event from each repository in turn until the count is reached, so that the random half is
  // spread over every repository and none gives more than it has. Within a repository every event is as
  // likely as any other: with n of its N events drawn, each stands for N / n.
  const others = repos.map(([repo, mine]) => ({ repo, events: mine.filter((event) => !event.flagged), take: 0 }));
  const turns = shuffled(others, next);
  for (let taken = 0; taken < wanted && turns.some((entry) => entry.take < entry.events.length); ) {
    for (const entry of turns) if (taken < wanted && entry.take < entry.events.length) (entry.take++, taken++);
  }
  for (const { repo, events: mine, take } of others) {
    const taken = shuffled(mine, next).slice(0, take);
    drawn.push(...taken.map((event): Drawn => ({ event, set: "random", weight: mine.length / take })));
    cells.push({ repo, set: "random", events: mine.length, functions: new Set(mine.map(functionOf)).size, drawnFunctions: new Set(taken.map(functionOf)).size, drawn: taken.length });
  }

  return { drawn: shuffled(drawn, next), cells };
}

export interface DrawnByScore {
  event: Event;
  /** `loud`: at least one arm scored the change above its line. `quiet`: none did. */
  set: "loud" | "quiet";
  /** Events of the same set that this one stands for. */
  weight: number;
  /** The arms that scored it above their line. Empty for a quiet event. */
  loudIn: string[];
}

export interface ByScoreOptions {
  /** Functions with a loud event taken at most. */
  functions: number;
  /** Loud events taken from one function at most. */
  eventsPerFunction: number;
  /** Quiet events taken. */
  quiet: number;
}

/**
 * The second kind of sample: events an arm reports, and a slice of the events no arm reports. The first
 * kind found one change in fifty that made documentation false, too few to compare arms on, so this one
 * looks where the arms point. The quiet slice keeps a labeller from learning that every item was reported,
 * and shows what all the arms miss.
 *
 * Loud events are drawn by function, as flagged events are: a function an arm reports at every one of its
 * changes would otherwise fill the sample. With F loud functions of which f are drawn, and k of a function's
 * m loud events drawn, each stands for (F / f) × (m / k). Quiet events are drawn one by one: N / n.
 */
export function drawByScore(events: Event[], loudIn: (event: Event) => string[], options: ByScoreOptions, next: () => number): { drawn: DrawnByScore[]; counts: { loud: number; loudFunctions: number; drawnFunctions: number; quiet: number } } {
  const arms = new Map(events.map((event) => [event, loudIn(event)]));
  const loud = events.filter((event) => arms.get(event)!.length > 0);
  const quiet = events.filter((event) => arms.get(event)!.length === 0);

  const groups = [...Map.groupBy(loud, (event) => `${event.repo} ${functionOf(event)}`).values()];
  const chosen = shuffled(groups, next).slice(0, options.functions);
  const drawn = chosen.flatMap((group) => {
    const taken = shuffled(group, next).slice(0, options.eventsPerFunction);
    return taken.map((event): DrawnByScore => ({ event, set: "loud", weight: (groups.length / chosen.length) * (group.length / taken.length), loudIn: arms.get(event)! }));
  });
  const slice = shuffled(quiet, next).slice(0, options.quiet);
  drawn.push(...slice.map((event): DrawnByScore => ({ event, set: "quiet", weight: quiet.length / slice.length, loudIn: [] })));

  return { drawn: shuffled(drawn, next), counts: { loud: loud.length, loudFunctions: groups.length, drawnFunctions: chosen.length, quiet: quiet.length } };
}
