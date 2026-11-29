import assert from "node:assert/strict";
import test from "node:test";
import { GameSession } from "../src/game-session.js";

function roundHarness(round) {
  const settled = [];
  const scheduled = [];
  const session = Object.assign(Object.create(GameSession.prototype), {
    ctx: { storage: { async setAlarm(at) { scheduled.push(at); } } },
    sql: { exec: () => ({ toArray: () => [round] }) },
    getActiveRound: () => round,
    readState: () => ({ balance: 888 }),
    cachedIdempotent: () => null,
    commitSettlement(actualRound, _state, result, multiplier, payout, _now, key) {
      settled.push({ roundId: actualRound.id, result, multiplier, payout, key });
      return { result, multiplier, payout };
    }
  });
  return { session, settled, scheduled };
}

test("Durable Object alarm settles a crashed round without a browser request", async () => {
  const round = { id: "alarm-bust", started_at: Date.now() - 5000, crash_point: 2.25 };
  const { session, settled } = roundHarness(round);

  await session.alarm();

  assert.deepEqual(settled, [{ roundId: round.id, result: "busted", multiplier: 2.25, payout: 0, key: null }]);
});

test("cash-out, status and alarm agree at x10, including a crash at the same multiplier", async () => {
  const key = "cashout-cap-00000001";
  for (const [crashPoint, result, payout] of [[25, "cashed_out", 1000], [10, "busted", 0]]) {
    const round = { id: "due", started_at: Date.now() - 20_000, crash_point: crashPoint, status: "running", stake: 100 };
    const cashOut = roundHarness(round);
    const status = roundHarness(round);
    const alarm = roundHarness(round);

    const cashOutResult = await (await cashOut.session.cashOut({ roundId: round.id, requestedMultiplierCents: 975 }, key)).json();
    const statusResult = await (await status.session.roundStatus(round.id)).json();
    await alarm.session.alarm();

    assert.deepEqual(cashOutResult, { result, multiplier: 10, payout });
    assert.deepEqual(statusResult, { status: result, ...cashOutResult });
    assert.deepEqual(alarm.settled, [{ roundId: round.id, result, multiplier: 10, payout, key: null }]);
    assert.equal(cashOut.settled[0].key, key);
  }
});

test("an early Durable Object alarm reschedules until the crash deadline", async () => {
  const round = { id: "alarm-early", started_at: Date.now() + 1000, crash_point: 1.02 };
  const { session, settled, scheduled } = roundHarness(round);

  await session.alarm();

  assert.equal(session.settlementAt(round), round.started_at + 25);
  assert.deepEqual(settled, []);
  assert.equal(scheduled.length, 1);
  assert.ok(scheduled[0] >= session.settlementAt(round));
});

test("an alarm after a round is already settled is a no-op", async () => {
  const { session, settled, scheduled } = roundHarness(null);

  await session.alarm();

  assert.deepEqual(settled, []);
  assert.deepEqual(scheduled, []);
});

test("replaying a round start restores its settlement alarm", async () => {
  const round = { id: "retry-round", started_at: Date.now(), crash_point: 3 };
  const { session, scheduled } = roundHarness(round);
  const response = await session.replayRoundStart({ round: { id: round.id } });
  assert.equal(response.status, 200);
  assert.deepEqual(scheduled, [session.settlementAt(round)]);
  session.ctx.storage.setAlarm = async () => { throw new Error("storage unavailable"); };
  await assert.rejects(session.replayRoundStart({ round: { id: round.id } }));
});
