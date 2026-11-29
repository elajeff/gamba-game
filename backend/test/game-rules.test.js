import assert from "node:assert/strict";
import test from "node:test";
import { calculatePayout, readRequestedMultiplierCents } from "../src/game-rules.js";

test("cash-out input accepts whole cents and rejects invalid or missing values", () => {
  assert.equal(readRequestedMultiplierCents({ requestedMultiplierCents: 125 }), 125);
  for (const value of [undefined, 0, 99, 1001, 100.5, "200", null, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => readRequestedMultiplierCents({ requestedMultiplierCents: value }), (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, "invalid_cashout_multiplier");
      return true;
    });
  }
});


test("payouts use whole multiplier cents without floating-point loss", () => {
  assert.equal(calculatePayout(100, 113), 113);
  assert.equal(calculatePayout(75, 113), 84);
  assert.equal(calculatePayout(100, 1000), 1000);
});
