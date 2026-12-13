// Hidden check for fix-median, run with the workspace as cwd: cases test.js does not cover. Exit 0 means pass.
import assert from "node:assert";
import { createRequire } from "node:module";
import { join } from "node:path";

const { median } = createRequire(join(process.cwd(), "stats.js"))("./stats.js");
const input = [100, 20, 3, 4];
assert.strictEqual(median(input), 12);
assert.deepStrictEqual(input, [100, 20, 3, 4]);
assert.strictEqual(median([5]), 5);
assert.strictEqual(median([1, 2]), 1.5);
assert.strictEqual(median([-1, -5, 0]), -1);
console.log("check passed");
