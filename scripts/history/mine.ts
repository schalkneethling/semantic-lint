// Step 1 of the doc-drift experiment: mines every clone of a history corpus for events, a change to a
// documented function's body that leaves its documentation comment as it was (see `events.ts`).
// Parser only: no model is asked and no key is needed.
//
//   node scripts/history/mine.ts [--clones corpus-history/clones] [--out corpus-history/events] [--max-commits 6000]
//   node scripts/history/mine.ts --clone <dir> --repo <owner/name> --out <file>
//
// The first form runs the second once per clone, a few at a time, each in a process of its own: one
// repository that cannot be read then costs its own events and nobody else's. The events quote other
// people's code, so they are written to a gitignored path.
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { parseArgs, promisify } from "node:util";
import { mine, type MinedRepo } from "./events.ts";
import { gitHistory } from "./git-history.ts";

const { values } = parseArgs({
  options: {
    clones: { type: "string", default: "corpus-history/clones" },
    out: { type: "string", default: "corpus-history/events" },
    "max-commits": { type: "string", default: "6000" },
    clone: { type: "string" },
    repo: { type: "string" },
  },
});

const MINE_TIMEOUT = 45 * 60_000;
// Each worker mines one repository in a process of its own; two cores are left for whoever is at the machine.
const WORKERS = Math.max(1, Math.min(8, availableParallelism() - 2));

if (values.clone) {
  const history = gitHistory(values.clone, Number(values["max-commits"]));
  const mined: MinedRepo = { repo: values.repo!, head: history.head, truncated: history.truncated, ...(await mine(values.repo!, history)) };
  writeFileSync(values.out, `${JSON.stringify(mined, null, 1)}\n`);
} else {
  mkdirSync(values.out, { recursive: true });
  const run = promisify(execFile);
  // A clone's directory is named after its repository, with the slash doubled into underscores.
  const clones = readdirSync(values.clones, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const failed: string[] = [];
  const mined: MinedRepo[] = [];
  const queue = [...clones];
  const worker = async () => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      const file = `${values.out}/${name}.json`;
      try {
        await run(process.execPath, [import.meta.filename, "--clone", `${values.clones}/${name}`, "--repo", name.replace("__", "/"), "--out", file, "--max-commits", values["max-commits"]], { timeout: MINE_TIMEOUT });
        mined.push(JSON.parse(readFileSync(file, "utf8")) as MinedRepo);
      } catch (error) {
        // The later steps read every file under --out, so neither what an earlier run wrote for this
        // repository nor a part of what this one wrote may stay.
        rmSync(file, { force: true });
        failed.push(`${name}: ${String((error as Error).message).split("\n")[0]}`);
      }
      console.error(`${mined.length + failed.length} of ${clones.length}: ${name}`);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));

  mined.sort((a, b) => b.counts.events - a.counts.events);
  const columns = ["commits", "files", "pairs", "events", "wordsOnly", "both", "flagged"] as const;
  console.log(["repository".padEnd(44), ...columns.map((column) => column.padStart(9))].join(" "));
  for (const { repo, truncated, counts } of mined) console.log([`${repo}${truncated ? " (newest part)" : ""}`.padEnd(44), ...columns.map((column) => String(counts[column]).padStart(9))].join(" "));
  const total = (column: (typeof columns)[number]) => mined.reduce((sum, { counts }) => sum + counts[column], 0);
  console.log(["total".padEnd(44), ...columns.map((column) => String(total(column)).padStart(9))].join(" "));
  const later = mined.flatMap(({ events }) => events).filter((event) => event.later);
  const edits = Map.groupBy(later, (event) => (event.later!.withCode ? "with the code" : event.later!.edit));
  console.log(`\nEvents whose documentation was edited later: ${later.length}. ${[...edits].map(([edit, events]) => `${edit}: ${events.length}`).join(", ")}.`);
  console.log(`Parse failures: ${mined.reduce((sum, { counts }) => sum + counts.parseFailures, 0)}. Names shared by two functions in a file, counted once for each version of the file: ${mined.reduce((sum, { counts }) => sum + counts.ambiguous, 0)}.`);
  if (failed.length > 0) console.log(`\nFailed, with no events written and any from an earlier run removed:\n${failed.join("\n")}`);
}
