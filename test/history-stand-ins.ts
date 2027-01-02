// What the history tests share: git kept to repositories made by the test, and a stand-in for the model.
// Importing this file changes the environment of the test's process, which is why it is not a test itself.
import { execFileSync } from "node:child_process";
import type { Ask } from "../src/engine/client.ts";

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

export const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** How much of a description the stand-in takes every comment to be. */
export const DESCRIBES = 0.8;

/**
 * Says how likely the comment is contradicted by the body it is shown, and answers each way of asking about
 * the change with a number of its own. It answers late, so that requests made together are in flight together.
 * A body is contradicted when it holds `false`, the text that makes the comment false; with none given, never.
 */
export function fakeAsk(falseWith = "30000"): { ask: Ask; asked: { state: string; types: string[] }[] } {
  const asked: { state: string; types: string[] }[] = [];
  const ask: Ask = async (state, questions) => {
    const sent = JSON.stringify(state);
    asked.push({ state: sent, types: Object.values(questions).map((question) => question.type) });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const noul = sent.includes("changed_lines") ? 0.7 : sent.includes("body_before") ? 0.6 : sent.includes(falseWith) ? 0.9 : 0.1;
    return {
      answers: Object.fromEntries(
        Object.entries(questions).map(([id, question]) => [
          id,
          question.type === "choice"
            ? { type: "choice" as const, choice: "describes", confidence: DESCRIBES, probabilities: { describes: DESCRIBES, explains: 0.1, other: 0.1 } }
            : { type: "noul" as const, noul },
        ]),
      ),
      usage: { input_tokens: 100, output_tokens: 1 },
    };
  };
  return { ask, asked };
}
