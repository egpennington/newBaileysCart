import assert from "node:assert/strict";
import { test } from "node:test";
import { FAMILY_MEMBER_CAPACITY, INVITE_TTL_MS } from "../../src/commands/familySync.js";

// BC-PLAY-READY-01 R1b (A3-PLAY; PL-PP-WP03-52): the approved invite policy values.
test("an invite expires exactly 48 hours after it is created", () => {
  assert.equal(INVITE_TTL_MS, 48 * 3_600_000);
});

test("a family holds at most six active members", () => {
  assert.equal(FAMILY_MEMBER_CAPACITY, 6);
});
