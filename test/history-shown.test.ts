import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertChunkSize, writeItems } from "../scripts/history/shown.ts";

const REFUSED = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];

test("a chunk size is a positive whole number", () => {
  assert.doesNotThrow(() => assertChunkSize(40));
  for (const size of REFUSED) assert.throws(() => assertChunkSize(size), /--chunk-size takes a positive whole number/, String(size));
});

test("items are not written with a chunk size that is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "history-shown-test-"));
  try {
    // With nothing to write, only the check itself can make these reject.
    for (const size of REFUSED) await assert.rejects(writeItems(dir, [], size, () => assert.fail("nothing is shown")), /--chunk-size/, String(size));
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
