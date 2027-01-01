import type { Ask } from "../../src/engine/client.ts";

// Tens of thousands of requests against a limit of 1,200 a minute: pace them, and retry the ones that
// still fail, because one rejected request would otherwise end a run that takes half an hour.
const REQUESTS_PER_MINUTE = 1000;
const MAX_ATTEMPTS = 6;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The same `ask`, kept under the service's rate limit and tried again when a request fails. */
export function paced(ask: Ask): Ask {
  let nextSlot = Date.now();
  return async (state, questions) => {
    for (let attempt = 1; ; attempt++) {
      const slot = Math.max(nextSlot, Date.now());
      nextSlot = slot + 60_000 / REQUESTS_PER_MINUTE;
      await sleep(slot - Date.now());
      try {
        return await ask(state, questions);
      } catch (error) {
        if (attempt === MAX_ATTEMPTS) throw error;
        await sleep(2 ** attempt * 1000);
      }
    }
  };
}
