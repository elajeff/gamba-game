import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { initializeGameSessionSchema } from "../src/database-schema.js";
import { GameSession } from "../src/game-session.js";

function state(overrides = {}) {
  return {
    balance: 0,
    roundNumber: 0,
    gameOver: false,
    waitingForLoan: true,
    activeLoans: [],
    history: [],
    loansTaken: { "444": false, "888": false, "1500": false },
    loansRepaid: { "444": false, "888": false, "1500": false },
    ...overrides
  };
}

function settleRound(gameState, { stake = 1, payout = 0, result = "BUSTED" } = {}) {
  return GameSession.prototype.settleRound.call(
    {},
    { id: "test-round", stake },
    gameState,
    result,
    result === "BUSTED" ? 0 : 1,
    payout,
    1_800_000_000_000
  );
}

function makeLoanHarness(initialState, { activeRound = null } = {}) {
  let storedState = structuredClone(initialState);
  const idempotency = new Map();

  const session = {
    ctx: { storage: { transactionSync(callback) { return callback(); } } },
    readState() { return storedState; },
    getActiveRound() { return activeRound; },
    cachedIdempotent(key, action) {
      const saved = idempotency.get(key);
      if (!saved) return null;
      if (saved.action !== action) {
        const error = new Error("Idempotency key reused for another action");
        error.status = 409;
        error.code = "idempotency_key_reused";
        throw error;
      }
      return saved.response;
    },
    publicState(value) {
      return structuredClone({
        balance: value.balance,
        roundNumber: value.roundNumber,
        gameOver: value.gameOver,
        waitingForLoan: value.waitingForLoan,
        activeLoans: value.activeLoans,
        loansTaken: value.loansTaken
      });
    },
    writeState(value) { storedState = structuredClone(value); },
    storeIdempotent(key, action, response) { idempotency.set(key, { action, response }); }
  };

  return {
    session,
    getState: () => structuredClone(storedState),
    idempotency
  };
}

async function takeLoan(harness, principal, key = "test-loan-key-0001") {
  const response = await GameSession.prototype.takeLoan.call(
    harness.session,
    { principal },
    key
  );
  return { status: response.status, data: await response.json() };
}

test("loan deadline decreases by exactly one after a settled round", () => {
  const gameState = state({
    activeLoans: [{ principal: 444, repayment: 533, roundsLeft: 4 }]
  });

  settleRound(gameState);

  assert.equal(gameState.activeLoans[0].roundsLeft, 3);
  assert.equal(gameState.roundNumber, 1);
  assert.equal(gameState.waitingForLoan, true);
  assert.equal(gameState.gameOver, false);
});

test("an expired debt with positive but insufficient balance causes default", () => {
  const gameState = state({
    balance: 100,
    activeLoans: [{ principal: 444, repayment: 533, roundsLeft: 1 }]
  });

  settleRound(gameState);

  assert.equal(gameState.activeLoans[0].roundsLeft, 0);
  assert.equal(gameState.gameOver, true);
  assert.equal(gameState.waitingForLoan, false);
});

test("an expired debt at zero balance gives the player a loan decision", () => {
  const gameState = state({
    balance: 0,
    activeLoans: [{ principal: 888, repayment: 1110, roundsLeft: 1 }]
  });

  settleRound(gameState);

  assert.equal(gameState.activeLoans[0].roundsLeft, 0);
  assert.equal(gameState.gameOver, false);
  assert.equal(gameState.waitingForLoan, true);
});

test("repays only affordable debts and prioritizes the nearest deadline", () => {
  const gameState = state({
    balance: 0,
    activeLoans: [
      { principal: 888, repayment: 1110, roundsLeft: 5 },
      { principal: 444, repayment: 533, roundsLeft: 1 }
    ]
  });

  const settlement = settleRound(gameState, { payout: 700, result: "CASHED OUT" });

  assert.deepEqual(settlement.repayments, [{ principal: 444, repayment: 533 }]);
  assert.equal(gameState.balance, 167);
  assert.deepEqual(gameState.activeLoans, [{ principal: 888, repayment: 1110, roundsLeft: 4 }]);
  assert.equal(gameState.gameOver, false);
});

test("repays multiple affordable debts in deadline order", () => {
  const gameState = state({
    balance: 0,
    activeLoans: [
      { principal: 444, repayment: 533, roundsLeft: 2 },
      { principal: 888, repayment: 1110, roundsLeft: 1 }
    ]
  });

  const settlement = settleRound(gameState, { payout: 2000, result: "CASHED OUT" });

  assert.deepEqual(settlement.repayments, [
    { principal: 888, repayment: 1110 },
    { principal: 444, repayment: 533 }
  ]);
  assert.equal(gameState.balance, 357);
  assert.equal(gameState.activeLoans.length, 0);
  // Payout 2000 - stake 1 - fees 89 and 222.
  assert.equal(settlement.historyItem.net, 1688);
});

test("valid 444-gold loan updates the wallet and establishes the deadline", async () => {
  const harness = makeLoanHarness(state());

  const result = await takeLoan(harness, 444);

  assert.equal(result.status, 200);
  assert.equal(result.data.loan.principal, 444);
  assert.equal(result.data.loan.repayment, 533);
  assert.equal(result.data.loan.roundsLeft, 8);
  assert.equal(result.data.extension, 0);
  assert.equal(result.data.state.balance, 444);
  assert.equal(result.data.state.waitingForLoan, false);
  assert.deepEqual(result.data.state.activeLoans, [
    { principal: 444, repayment: 533, roundsLeft: 8 }
  ]);
  assert.equal(result.data.state.loansTaken["444"], true);
});

test("replaying the same loan idempotency key does not issue a second loan", async () => {
  const harness = makeLoanHarness(state());

  const first = await takeLoan(harness, 444, "same-loan-key-0001");
  const replay = await takeLoan(harness, 444, "same-loan-key-0001");

  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, first.data);
  assert.equal(harness.getState().balance, 444);
  assert.equal(harness.getState().activeLoans.length, 1);
});

test("taking a different loan extends existing deadlines by half the nearest remaining deadline", async () => {
  const harness = makeLoanHarness(state({
    balance: 0,
    activeLoans: [{ principal: 444, repayment: 533, roundsLeft: 7 }],
    loansTaken: { "444": true, "888": false, "1500": false }
  }));

  const result = await takeLoan(harness, 888, "extend-loan-key-0001");

  assert.equal(result.status, 200);
  assert.equal(result.data.extension, 4);
  assert.equal(result.data.state.balance, 888);
  assert.deepEqual(result.data.state.activeLoans, [
    { principal: 444, repayment: 533, roundsLeft: 11 },
    { principal: 888, repayment: 1110, roundsLeft: 10 }
  ]);
  assert.equal(result.data.loan.roundsLeft, 10);
});

test("the fee of a loan repaid while borrowing counts in the net result", async () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(query, ...params) { const rows = db.prepare(query).all(...params); return { toArray: () => rows }; } };
  initializeGameSessionSchema(sql);
  sql.exec("INSERT INTO session_stats(id,updated_at) VALUES(1,0)");
  const harness = makeLoanHarness(state({
    activeLoans: [{ principal: 444, repayment: 533, roundsLeft: 0 }],
    loansTaken: { "444": true, "888": false, "1500": false }
  }));
  harness.session.sql = sql;

  const result = await takeLoan(harness, 1500);

  assert.deepEqual(result.data.immediateRepayments, [{ principal: 444, repayment: 533 }]);
  assert.equal(result.data.profile.stats.netResult, -89);
});

test("active rounds and game-over state block loan issuance", async () => {
  const running = makeLoanHarness(state(), { activeRound: { id: "round" } });
  await assert.rejects(
    () => takeLoan(running, 444),
    (error) => error?.status === 409 && error?.code === "round_in_progress"
  );

  const over = makeLoanHarness(state({ gameOver: true }));
  await assert.rejects(
    () => takeLoan(over, 444),
    (error) => error?.status === 409 && error?.code === "game_over"
  );
});
