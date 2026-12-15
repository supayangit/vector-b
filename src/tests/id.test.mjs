import assert from "node:assert/strict";
import { generateId, isValidId } from "../utils/id.js";

const id = generateId();
assert.equal(id.length, 24);
assert.match(id, /^[0-9a-f]{24}$/);
assert.equal(isValidId(id), true);
for (const invalid of [null, undefined, 12, "", "A".repeat(24), "g".repeat(24), "a".repeat(23), "a".repeat(25)]) {
	assert.equal(isValidId(invalid), false);
}
console.log("id utility: 2 checks passed");
