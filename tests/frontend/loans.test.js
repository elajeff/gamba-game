import assert from "node:assert/strict";
import test from "node:test";
import { LOANS as serverLoans } from "../../backend/src/game-rules.js";
import { LOANS } from "../../loans.js";

test("the page offers the same loans as the server", () => {
  const terms = loans => Object.entries(loans).map(([principal, { repayment, rounds }]) => ({ principal, repayment, rounds }));
  assert.deepEqual(terms(LOANS), terms(serverLoans));
});
