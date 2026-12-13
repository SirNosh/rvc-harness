const assert = require("node:assert");
const { median } = require("./stats.js");

assert.strictEqual(median([3, 1, 2]), 2);
assert.strictEqual(median([10, 9, 2]), 9);
assert.strictEqual(median([4, 1, 3, 2]), 2.5);
console.log("all tests passed");
